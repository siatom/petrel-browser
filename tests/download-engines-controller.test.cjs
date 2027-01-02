'use strict';

// 下载引擎控制器单测：注入假 registry + 假 app，不发任何真实子进程。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDownloadEnginesController } = require('../src/main/app/download-engines-controller');
const { t } = require('../src/main/i18n');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-engine-controller-'));
}

const ADAPTERS = {
  aria2c: { id: 'aria2c', label: 'aria2c', envVar: 'PETREL_ARIA2C', defaultCommand: 'aria2c', supportsCredentials: true },
  curl: { id: 'curl', label: 'curl', envVar: 'PETREL_CURL', defaultCommand: 'curl', supportsCredentials: true },
  gopeed: { id: 'gopeed', label: 'gopeed', envVar: 'PETREL_GOPEED', defaultCommand: 'gopeed', supportsCredentials: false },
};

// 假 registry：记录每次 check 调用的 [id, command]，结果可由 emulate 控制。
function makeRegistry(emulate) {
  const checks = [];
  const registry = {
    checks,
    adapters: ADAPTERS,
    env: {},
    commandFor: (id, settings) => settings.paths[id] || ADAPTERS[id].defaultCommand,
    check: async (id, command) => {
      checks.push([id, command]);
      const custom = typeof emulate === 'function' ? emulate(id, command) : null;
      if (custom) return custom;
      return { available: true, version: '1.0.0', error: '' };
    },
    resolveCached: command => command,
    candidates: () => [],
  };
  return registry;
}

function makeController({ registry, isTrustedShell = () => true, directory = makeTempDir(), withApp = true } = {}) {
  const deps = { t, isTrustedShell, registry };
  if (withApp) {
    deps.app = { getPath: () => directory };
  }
  return { controller: createDownloadEnginesController(deps), directory, registry };
}

test('check 动作只探测一次，并用这次结果构造 state', async () => {
  const registry = makeRegistry();
  const { controller } = makeController({ registry });
  const result = await controller.handle({}, 'check', { id: 'curl' });
  assert.equal(result.error, undefined);
  const curlChecks = registry.checks.filter(([id]) => id === 'curl');
  assert.deepEqual(curlChecks, [['curl', 'curl']]);
  // 其余引擎各探测一次（缓存为空），curl 不再被二次 force 探测
  assert.equal(registry.checks.length, 3);
  assert.equal(result.state.engines.curl.available, true);
  assert.equal(result.state.engines.curl.checked, true);
  assert.deepEqual(result.state.order, ['aria2c', 'curl', 'gopeed']);

  // 再次 check 同一个引擎：只重新探测它自己，其它引擎命中缓存
  await controller.handle({}, 'check', { id: 'curl' });
  assert.equal(registry.checks.filter(([id]) => id === 'curl').length, 2);
  assert.equal(registry.checks.filter(([id]) => id === 'aria2c').length, 1);
  assert.equal(registry.checks.filter(([id]) => id === 'gopeed').length, 1);
});

test('check 带临时路径：用归一后的命令探测一次并反映在 state 里', async () => {
  const registry = makeRegistry();
  const { controller } = makeController({ registry });
  const result = await controller.handle({}, 'check', { id: 'gopeed', path: '  "D:\\tools\\gopeed.exe"  ' });
  assert.equal(result.error, undefined);
  assert.deepEqual(registry.checks.filter(([id]) => id === 'gopeed'), [['gopeed', 'D:\\tools\\gopeed.exe']]);
  assert.equal(result.state.engines.gopeed.command, 'D:\\tools\\gopeed.exe');
  // 仅探测、不落盘
  assert.equal(controller.settings.paths.gopeed, '');
});

test('save-path：合法路径只探测一次并落盘，不再重复探测同一命令', async () => {
  const directory = makeTempDir();
  const registry = makeRegistry();
  const { controller } = makeController({ registry, directory });
  controller.load();
  const result = await controller.handle({}, 'save-path', { id: 'curl', path: 'C:\\tools\\curl.exe' });
  assert.equal(result.error, undefined);
  assert.deepEqual(registry.checks.filter(([id]) => id === 'curl'), [['curl', 'C:\\tools\\curl.exe']]);
  assert.equal(controller.settings.paths.curl, 'C:\\tools\\curl.exe');
  assert.equal(result.state.engines.curl.command, 'C:\\tools\\curl.exe');
  assert.equal(result.state.engines.curl.custom, 'C:\\tools\\curl.exe');
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'download-engines.json'), 'utf8'));
  assert.equal(saved.paths.curl, 'C:\\tools\\curl.exe');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('save-path：不可用路径不落盘，错误信息来自这次探测且只探测一次', async () => {
  const directory = makeTempDir();
  const registry = makeRegistry((id, command) => (
    command === 'C:\\bad\\curl.exe' ? { available: false, version: '', error: '坏了' } : null
  ));
  const { controller } = makeController({ registry, directory });
  controller.load();
  const result = await controller.handle({}, 'save-path', { id: 'curl', path: 'C:\\bad\\curl.exe' });
  assert.equal(result.error, '坏了');
  assert.deepEqual(registry.checks.filter(([id]) => id === 'curl'), [['curl', 'C:\\bad\\curl.exe']]);
  assert.equal(controller.settings.paths.curl, '');
  // 落盘文件保持原样（没有被写入坏路径）
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'download-engines.json'), 'utf8'));
  assert.equal(saved.paths.curl, '');
  assert.equal(result.state.engines.curl.available, false);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('save-path：含换行的非法输入直接拒绝，不发起任何探测', async () => {
  const registry = makeRegistry();
  const { controller } = makeController({ registry });
  const result = await controller.handle({}, 'save-path', { id: 'curl', path: 'curl\nevil' });
  assert.equal(result.error, t('downloadEngines.error.invalidPath', { engine: 'curl' }));
  // 拒绝时只回带当前 state（默认命令的探测），绝不拿非法路径去探测
  assert.equal(registry.checks.some(([, command]) => /evil/.test(command)), false);
  assert.equal(controller.settings.paths.curl, '');
});

test('未 load() 前写入设置被拒绝：不落盘、不产生任何文件（含 CWD 的 .tmp）', async () => {
  const registry = makeRegistry();
  const { controller } = makeController({ registry });
  const before = new Set(fs.readdirSync(process.cwd()));
  const result = await controller.handle({}, 'set-enabled', { id: 'curl', enabled: false });
  assert.equal(result.error, t('downloadEngines.saveFailed'));
  assert.equal(controller.settings.enabled.curl, true, '设置不应被改动');
  const created = fs.readdirSync(process.cwd()).filter(name => !before.has(name));
  assert.deepEqual(created, [], '不得在 CWD 产生 .tmp 等文件');
  assert.equal(fs.existsSync(path.join(process.cwd(), '.tmp')), false);

  const reorder = await controller.handle({}, 'reorder', { order: ['gopeed', 'curl', 'aria2c'] });
  assert.equal(reorder.error, t('downloadEngines.saveFailed'));
  assert.deepEqual(controller.settings.order, ['aria2c', 'curl', 'gopeed']);
});

test('isTrustedShell 缺省或返回 false 时一律拒绝，且不触发探测', async () => {
  const registry = makeRegistry();
  const missing = makeController({ registry, isTrustedShell: null });
  const denied = await missing.controller.handle({}, 'read');
  assert.deepEqual(denied, { error: t('common.error.notAllowed') });

  const rejecting = makeController({ registry, isTrustedShell: () => false });
  const blocked = await rejecting.controller.handle({}, 'check', { id: 'curl' });
  assert.deepEqual(blocked, { error: t('common.error.notAllowed') });
  assert.equal(registry.checks.length, 0);
});

test('load()：旧 aria2c-path 为空文件也迁移落盘并删除旧文件', () => {
  const directory = makeTempDir();
  fs.writeFileSync(path.join(directory, 'aria2c-path'), '   \n', 'utf8');
  const registry = makeRegistry();
  const { controller } = makeController({ registry, directory });
  controller.load();
  assert.equal(fs.existsSync(path.join(directory, 'aria2c-path')), false, '空旧文件应被清理');
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'download-engines.json'), 'utf8'));
  assert.deepEqual(saved.order, ['aria2c', 'curl', 'gopeed']);
  assert.equal(saved.paths.aria2c, '');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('load()：旧 aria2c-path 有内容时迁移路径并删除旧文件', () => {
  const directory = makeTempDir();
  fs.writeFileSync(path.join(directory, 'aria2c-path'), '  "C:\\tools\\aria2c.exe"\n', 'utf8');
  const registry = makeRegistry();
  const { controller } = makeController({ registry, directory });
  controller.load();
  assert.equal(controller.settings.paths.aria2c, 'C:\\tools\\aria2c.exe');
  assert.equal(fs.existsSync(path.join(directory, 'aria2c-path')), false);
  assert.equal(fs.existsSync(path.join(directory, 'download-engines.json')), true);
  fs.rmSync(directory, { recursive: true, force: true });
});
