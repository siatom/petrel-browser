'use strict';

// 下载引擎控制器单测：注入假 registry + 假 app，不发任何真实子进程/网络请求。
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
};

// 假 registry：记录每次 check 调用的 [id, command]，结果可由 emulate 控制。
function makeRegistry(emulate) {
  const checks = [];
  const registry = {
    checks,
    adapters: ADAPTERS,
    env: {},
    commandFor: (id, settings) => (ADAPTERS[id] ? settings.paths[id] || ADAPTERS[id].defaultCommand : ''),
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

function makeInstaller(overrides = {}) {
  const calls = { supported: [], install: 0 };
  const installer = {
    calls,
    supported: id => {
      calls.supported.push(id);
      return typeof overrides.supported === 'function' ? overrides.supported(id) : true;
    },
    install: async id => {
      calls.install++;
      if (typeof overrides.install === 'function') return overrides.install(id);
      return { executablePath: '/engines/' + id + '/' + id, version: '1.0.0' };
    },
  };
  return installer;
}

function makeController({ registry, isTrustedShell = () => true, directory = makeTempDir(), withApp = true, installer, platform, arch } = {}) {
  const deps = { t, isTrustedShell, registry };
  if (withApp) deps.app = { getPath: () => directory };
  if (installer) deps.installer = installer;
  if (platform) deps.platform = platform;
  if (arch) deps.arch = arch;
  return { controller: createDownloadEnginesController(deps), directory, registry, installer };
}

test('check 动作只探测一次，并用这次结果构造 state', async () => {
  const registry = makeRegistry();
  const { controller } = makeController({ registry });
  const result = await controller.handle({}, 'check', { id: 'curl' });
  assert.equal(result.error, undefined);
  const curlChecks = registry.checks.filter(([id]) => id === 'curl');
  assert.deepEqual(curlChecks, [['curl', 'curl']]);
  // 其余引擎各探测一次（缓存为空），curl 不再被二次 force 探测
  assert.equal(registry.checks.length, 2);
  assert.equal(result.state.engines.curl.available, true);
  assert.equal(result.state.engines.curl.checked, true);
  assert.deepEqual(result.state.order, ['aria2c', 'curl']);

  // 再次 check 同一个引擎：只重新探测它自己，其它引擎命中缓存
  await controller.handle({}, 'check', { id: 'curl' });
  assert.equal(registry.checks.filter(([id]) => id === 'curl').length, 2);
  assert.equal(registry.checks.filter(([id]) => id === 'aria2c').length, 1);
});

test('check 带临时路径：用归一后的命令探测一次并反映在 state 里', async () => {
  const registry = makeRegistry();
  const { controller } = makeController({ registry });
  const result = await controller.handle({}, 'check', { id: 'aria2c', path: '  "D:\\tools\\aria2c.exe"  ' });
  assert.equal(result.error, undefined);
  assert.deepEqual(registry.checks.filter(([id]) => id === 'aria2c'), [['aria2c', 'D:\\tools\\aria2c.exe']]);
  assert.equal(result.state.engines.aria2c.command, 'D:\\tools\\aria2c.exe');
  // 仅探测、不落盘
  assert.equal(controller.settings.paths.aria2c, '');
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

  const reorder = await controller.handle({}, 'reorder', { order: ['curl', 'aria2c'] });
  assert.equal(reorder.error, t('downloadEngines.saveFailed'));
  assert.deepEqual(controller.settings.order, ['aria2c', 'curl']);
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
  assert.deepEqual(saved.order, ['aria2c', 'curl']);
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

test('install：下载安装后探测一次并自动保存路径', async () => {
  const directory = makeTempDir();
  const registry = makeRegistry();
  const installer = makeInstaller();
  const { controller } = makeController({ registry, directory, installer });
  controller.load();
  const result = await controller.handle({}, 'install', { id: 'aria2c' });
  assert.equal(result.error, undefined);
  assert.equal(installer.calls.install, 1);
  assert.deepEqual(registry.checks.filter(([id]) => id === 'aria2c'), [['aria2c', '/engines/aria2c/aria2c']]);
  assert.equal(controller.settings.paths.aria2c, '/engines/aria2c/aria2c');
  assert.equal(result.state.engines.aria2c.available, true);
  assert.equal(result.state.engines.aria2c.installable, true);
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'download-engines.json'), 'utf8'));
  assert.equal(saved.paths.aria2c, '/engines/aria2c/aria2c');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('install：当前平台不支持或引擎不提供自动安装（curl）时报错且不调用安装器', async () => {
  const directory = makeTempDir();
  const registry = makeRegistry();
  const installer = makeInstaller({ supported: id => id !== 'curl' });
  const { controller } = makeController({ registry, directory, installer });
  controller.load();
  const result = await controller.handle({}, 'install', { id: 'curl' });
  assert.equal(result.error, t('downloadEngines.install.error.unsupported', { engine: 'curl' }));
  assert.equal(installer.calls.install, 0);
  assert.equal(result.state.engines.curl.installable, false);
  assert.equal(controller.settings.paths.curl, '');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('install：安装器出错时映射为对应文案且不落盘路径', async () => {
  const directory = makeTempDir();
  const registry = makeRegistry();
  const installer = makeInstaller({
    install: async () => { throw Object.assign(new Error('checksum'), { code: 'checksum' }); },
  });
  const { controller } = makeController({ registry, directory, installer });
  controller.load();
  const result = await controller.handle({}, 'install', { id: 'aria2c' });
  assert.equal(result.error, t('downloadEngines.install.error.checksum', { engine: 'aria2c' }));
  assert.equal(controller.settings.paths.aria2c, '');
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'download-engines.json'), 'utf8'));
  assert.equal(saved.paths.aria2c, '');
  assert.equal(installer.calls.install, 1);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('install：安装后探测失败时报校验失败且不保存路径', async () => {
  const directory = makeTempDir();
  const registry = makeRegistry((id, command) => (
    command === '/engines/aria2c/aria2c' ? { available: false, version: '', error: '坏了' } : null
  ));
  const installer = makeInstaller();
  const { controller } = makeController({ registry, directory, installer });
  controller.load();
  const result = await controller.handle({}, 'install', { id: 'aria2c' });
  assert.equal(result.error, t('downloadEngines.install.error.verify', { engine: 'aria2c' }));
  assert.equal(controller.settings.paths.aria2c, '');
  assert.equal(result.state.engines.aria2c.available, false);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('install：同一引擎安装进行中时拒绝重复请求', async () => {
  const directory = makeTempDir();
  const registry = makeRegistry();
  let release;
  const installer = makeInstaller({
    install: () => new Promise(resolve => { release = () => resolve({ executablePath: '/engines/aria2c/aria2c', version: '1.0.0' }); }),
  });
  const { controller } = makeController({ registry, directory, installer });
  controller.load();
  const first = controller.handle({}, 'install', { id: 'aria2c' });
  await new Promise(resolve => setImmediate(resolve));
  const second = await controller.handle({}, 'install', { id: 'aria2c' });
  assert.equal(second.error, t('downloadEngines.install.busy', { engine: 'aria2c' }));
  release();
  const done = await first;
  assert.equal(done.error, undefined);
  assert.equal(installer.calls.install, 1);
  fs.rmSync(directory, { recursive: true, force: true });
});
