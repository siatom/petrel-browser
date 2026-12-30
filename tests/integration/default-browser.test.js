const assert = require('node:assert/strict');
const {
  DEFAULT_APPS_URI,
  buildOpenCommand,
  createWindowsRegistry,
  parseRegistryValue,
  createDefaultBrowser,
  urlsFromCommandLine,
} = require('../../src/main/default-browser');

function fakeRegistry() {
  const values = new Map();
  const key = (path, name) => path + '\n' + (name ?? '');
  return {
    values,
    get(path, name) { return values.has(key(path, name)) ? values.get(key(path, name)) : null; },
    set(path, name, data) { values.set(key(path, name), data); },
  };
}

async function run() {
  assert.equal(buildOpenCommand({ execPath: 'C:\\Apps\\Petrel\\Petrel.exe' }), '"C:\\Apps\\Petrel\\Petrel.exe" "%1"');
  assert.equal(
    buildOpenCommand({ execPath: 'C:\\Electron\\electron.exe', appPath: 'D:\\My Projects\\petrel-browser', development: true }),
    '"C:\\Electron\\electron.exe" "D:\\My Projects\\petrel-browser" --dev "%1"',
  );

  assert.equal(parseRegistryValue('    ProgId    REG_SZ    ChromeHTML\r\n', 'ProgId'), 'ChromeHTML');
  assert.equal(parseRegistryValue('    (Default)    REG_SZ    "C:\\Petrel.exe" "%1"\r\n', undefined), '"C:\\Petrel.exe" "%1"');
  assert.equal(parseRegistryValue('    (默认)    REG_SZ    值\r\n', undefined), '值');
  assert.equal(parseRegistryValue('    Hash    REG_SZ    abc\r\n', 'ProgId'), null);

  const calls = [];
  const registry = createWindowsRegistry((file, args) => {
    calls.push([file, args]);
    if (args[1] === 'C:\\missing') throw new Error('not found');
    return '\nHKEY_CURRENT_USER\\Example\n    ProgId    REG_SZ    PetrelHTML\n\n';
  });
  assert.equal(registry.get('C:\\missing', 'ProgId'), null);
  assert.equal(registry.get('C:\\example', 'ProgId'), 'PetrelHTML');
  registry.set('HKCU\\Software\\Example', undefined, 'value');
  registry.set('HKCU\\Software\\Example', 'Name', 'value');
  assert.deepEqual(calls[1][1], ['query', 'C:\\example', '/v', 'ProgId']);
  assert.deepEqual(calls[2][1], ['add', 'HKCU\\Software\\Example', '/ve', '/t', 'REG_SZ', '/d', 'value', '/f']);
  assert.deepEqual(calls[3][1], ['add', 'HKCU\\Software\\Example', '/v', 'Name', '/t', 'REG_SZ', '/d', 'value', '/f']);

  let settingsUri = '';
  const windowsRegistry = fakeRegistry();
  const browser = createDefaultBrowser({
    platform: 'win32',
    execPath: 'C:\\Apps\\Petrel\\Petrel.exe',
    appPath: null,
    registry: windowsRegistry,
    openSettings: async uri => { settingsUri = uri; },
  });
  assert.deepEqual(browser.status(), { supported: true, isDefault: false, registered: false });
  browser.register();
  assert.equal(
    windowsRegistry.get('HKCU\\Software\\Classes\\PetrelHTML\\shell\\open\\command', undefined),
    '"C:\\Apps\\Petrel\\Petrel.exe" "%1"',
  );
  assert.equal(
    windowsRegistry.get('HKCU\\Software\\RegisteredApplications', 'Petrel'),
    'Software\\Clients\\StartMenuInternet\\Petrel\\Capabilities',
  );
  assert.equal(
    windowsRegistry.get('HKCU\\Software\\Clients\\StartMenuInternet\\Petrel\\Capabilities\\URLAssociations', 'http'),
    'PetrelHTML',
  );
  assert.equal(
    windowsRegistry.get('HKCU\\Software\\Clients\\StartMenuInternet\\Petrel\\Capabilities\\URLAssociations', 'https'),
    'PetrelHTML',
  );
  assert.deepEqual(browser.status(), { supported: true, isDefault: false, registered: true });
  await browser.openSettings();
  assert.equal(settingsUri, DEFAULT_APPS_URI);
  windowsRegistry.set('HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', 'ProgId', 'PetrelHTML');
  windowsRegistry.set('HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', 'ProgId', 'PetrelHTML');
  assert.deepEqual(browser.status(), { supported: true, isDefault: true, registered: true });

  const unsupported = createDefaultBrowser({ platform: 'linux' });
  assert.deepEqual(unsupported.status(), { supported: false, isDefault: false, registered: false });
  assert.throws(() => unsupported.register(), /不支持/);
  await assert.rejects(unsupported.openSettings(), /不支持/);

  assert.deepEqual(
    urlsFromCommandLine(['electron.exe', '.', '--dev', 'https://example.com/a', 'not-a-url', 'http://example.org/b', 'https://example.com/a']),
    ['https://example.com/a', 'http://example.org/b'],
  );
  console.log('默认浏览器注册、状态检测与命令行链接解析集成测试通过');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
