const assert = require('node:assert');
const { defaultBrowserStatus, buildOpenCommand, createDefaultBrowser } = require('../src/main/default-browser');

const URL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations';
const PROG_ID_KEY = 'HKCU\\Software\\Classes\\PetrelHTML';

function memoryRegistry(values) {
  const index = new Map(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]));
  return { get: (key, name) => index.get((key + '|' + name).toLowerCase()) ?? null };
}

const command = buildOpenCommand({ execPath: 'C:\\Program Files\\Petrel\\Petrel.exe' });

async function main() {
  // 旧系统：只有 UserChoice。
  let registry = memoryRegistry({
    [URL_KEY + '\\http\\UserChoice|ProgId']: 'PetrelHTML',
    [URL_KEY + '\\https\\UserChoice|ProgId']: 'PetrelHTML',
    [PROG_ID_KEY + '\\shell\\open\\command|undefined']: command,
  });
  assert.deepStrictEqual(await defaultBrowserStatus(registry, command), { isDefault: true, registered: true });

  // Windows 11 24H2+：UserChoiceLatest 为新选择，旧 UserChoice 保留旧值，应以后者为准。
  registry = memoryRegistry({
    [URL_KEY + '\\http\\UserChoiceLatest\\ProgId|ProgId']: 'PetrelHTML',
    [URL_KEY + '\\https\\UserChoiceLatest\\ProgId|ProgId']: 'PetrelHTML',
    [URL_KEY + '\\http\\UserChoice|ProgId']: 'BraveHTML',
    [URL_KEY + '\\https\\UserChoice|ProgId']: 'BraveHTML',
    [PROG_ID_KEY + '\\shell\\open\\command|undefined']: command,
  });
  assert.deepStrictEqual(await defaultBrowserStatus(registry, command), { isDefault: true, registered: true });

  // 用户又切回其他浏览器：UserChoiceLatest 更新，旧值仍为 Petrel 时不能误判。
  registry = memoryRegistry({
    [URL_KEY + '\\http\\UserChoiceLatest\\ProgId|ProgId']: 'BraveHTML',
    [URL_KEY + '\\https\\UserChoiceLatest\\ProgId|ProgId']: 'BraveHTML',
    [URL_KEY + '\\http\\UserChoice|ProgId']: 'PetrelHTML',
    [URL_KEY + '\\https\\UserChoice|ProgId']: 'PetrelHTML',
    [PROG_ID_KEY + '\\shell\\open\\command|undefined']: command,
  });
  assert.deepStrictEqual(await defaultBrowserStatus(registry, command), { isDefault: false, registered: true });

  // 只设了 https：不算默认。
  registry = memoryRegistry({
    [URL_KEY + '\\https\\UserChoiceLatest\\ProgId|ProgId']: 'PetrelHTML',
    [URL_KEY + '\\http\\UserChoice|ProgId']: 'BraveHTML',
    [PROG_ID_KEY + '\\shell\\open\\command|undefined']: command,
  });
  assert.deepStrictEqual(await defaultBrowserStatus(registry, command), { isDefault: false, registered: true });

  // 注册命令不一致（例如指向旧路径）时 registered 为 false。
  registry = memoryRegistry({
    [URL_KEY + '\\http\\UserChoiceLatest\\ProgId|ProgId']: 'PetrelHTML',
    [URL_KEY + '\\https\\UserChoiceLatest\\ProgId|ProgId']: 'PetrelHTML',
    [PROG_ID_KEY + '\\shell\\open\\command|undefined']: '"C:\\Old\\Petrel.exe" "%1"',
  });
  assert.deepStrictEqual(await defaultBrowserStatus(registry, command), { isDefault: true, registered: false });

  // 开发模式只读：不写注册表，register() 以 READONLY 拒绝，status 带 readonly 标记。
  const writes = [];
  const spyRegistry = {
    get: () => null,
    async getAsync() { return null; },
    set: (key, name, data) => { writes.push([key, name, data]); },
    async setAsync(key, name, data) { writes.push([key, name, data]); },
  };
  const devService = createDefaultBrowser({
    platform: 'win32', execPath: 'C:\\Dev\\electron.exe', appPath: 'D:\\CodeProjects\\petrel-browser', development: true, registry: spyRegistry,
  });
  assert.strictEqual(devService.readonly, true);
  assert.deepStrictEqual(await devService.status(), { supported: true, readonly: true, isDefault: false, registered: false });
  await assert.rejects(() => devService.register(), error => error.code === 'READONLY');
  assert.strictEqual(writes.length, 0, 'development mode must not write the registry');

  // 安装版：允许写入，且注册命令不带 --dev、指向安装后的 exe。
  const installedExe = 'C:\\Users\\petrel\\AppData\\Local\\Programs\\Petrel\\Petrel.exe';
  const installedService = createDefaultBrowser({
    platform: 'win32', execPath: installedExe, appPath: null, development: false, registry: spyRegistry,
  });
  assert.strictEqual(installedService.readonly, false);
  const registered = await installedService.register();
  assert.strictEqual(registered, '"' + installedExe + '" "%1"');
  assert.ok(writes.some(([key, name, data]) => key.endsWith('RegisteredApplications') && name === 'Petrel' && data.endsWith('Capabilities')));
  assert.ok(writes.some(([key, name, data]) => key.endsWith('PetrelHTML\\shell\\open\\command') && data === registered));
  assert.ok(writes.every(([, , data]) => !String(data).includes('--dev')));
  assert.ok(writes.every(([, , data]) => !String(data).includes('electron.exe')));

  console.log('default-browser: all assertions passed');
}

main().catch(error => { console.error(error); process.exit(1); });
