const { execFileSync } = require('node:child_process');
const { httpUrl } = require('./address');

const APP_NAME = 'Petrel';
const PROG_ID = 'PetrelHTML';
const CLIENT_KEY = 'HKCU\\Software\\Clients\\StartMenuInternet\\' + APP_NAME;
const CAPABILITIES_KEY = CLIENT_KEY + '\\Capabilities';
const CAPABILITIES_REGISTRY_PATH = 'Software\\Clients\\StartMenuInternet\\' + APP_NAME + '\\Capabilities';
const PROG_ID_KEY = 'HKCU\\Software\\Classes\\' + PROG_ID;
const REGISTERED_APPLICATIONS_KEY = 'HKCU\\Software\\RegisteredApplications';
const URL_ASSOCIATIONS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations';
const DEFAULT_APPS_URI = 'ms-settings:defaultapps?registeredAppUser=' + encodeURIComponent(APP_NAME);

function quote(value) {
  return '"' + String(value) + '"';
}

function buildOpenCommand({ execPath, appPath, development = false }) {
  const executable = quote(execPath);
  if (!appPath) return executable + ' "%1"';
  return executable + ' ' + quote(appPath) + (development ? ' --dev' : '') + ' "%1"';
}

function defaultExec(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000,
  });
}

function parseRegistryValue(output, name) {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(.+?)\s+(REG_[A-Z_]+)(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const [, entryName, , data = ''] = match;
    if (name === undefined || entryName.toLowerCase() === name.toLowerCase()) return data;
  }
  return null;
}

function createWindowsRegistry(exec = defaultExec) {
  return {
    get(key, name) {
      const args = ['query', key];
      if (name === undefined) args.push('/ve');
      else args.push('/v', name);
      let output;
      try {
        output = exec('reg.exe', args);
      } catch {
        return null;
      }
      return parseRegistryValue(output, name);
    },
    set(key, name, data) {
      const args = ['add', key];
      if (name === undefined) args.push('/ve');
      else args.push('/v', name);
      args.push('/t', 'REG_SZ', '/d', data, '/f');
      exec('reg.exe', args);
    },
  };
}

function registerWindowsDefaultBrowser(registry, options) {
  const command = buildOpenCommand(options);
  const icon = quote(options.execPath) + ',0';
  const entries = [
    [CAPABILITIES_KEY, undefined, APP_NAME],
    [CAPABILITIES_KEY, 'ApplicationName', APP_NAME],
    [CAPABILITIES_KEY, 'ApplicationDescription', 'Petrel 浏览器'],
    [CAPABILITIES_KEY, 'ApplicationIcon', icon],
    [CAPABILITIES_KEY + '\\URLAssociations', 'http', PROG_ID],
    [CAPABILITIES_KEY + '\\URLAssociations', 'https', PROG_ID],
    [CLIENT_KEY + '\\DefaultIcon', undefined, icon],
    [CLIENT_KEY + '\\shell\\open\\command', undefined, command],
    [PROG_ID_KEY, undefined, 'Petrel HTML Document'],
    [PROG_ID_KEY + '\\Application', 'ApplicationName', APP_NAME],
    [PROG_ID_KEY + '\\Application', 'ApplicationIcon', icon],
    [PROG_ID_KEY + '\\DefaultIcon', undefined, icon],
    [PROG_ID_KEY + '\\shell\\open\\command', undefined, command],
    [REGISTERED_APPLICATIONS_KEY, APP_NAME, CAPABILITIES_REGISTRY_PATH],
  ];
  for (const [key, name, data] of entries) registry.set(key, name, data);
  return command;
}

function defaultBrowserStatus(registry, command) {
  const http = registry.get(URL_ASSOCIATIONS_KEY + '\\http\\UserChoice', 'ProgId');
  const https = registry.get(URL_ASSOCIATIONS_KEY + '\\https\\UserChoice', 'ProgId');
  const isDefault = http?.toLowerCase() === PROG_ID.toLowerCase() && https?.toLowerCase() === PROG_ID.toLowerCase();
  const registeredCommand = registry.get(PROG_ID_KEY + '\\shell\\open\\command');
  const registered = typeof registeredCommand === 'string' &&
    registeredCommand.trim().toLowerCase() === command.trim().toLowerCase();
  return { isDefault, registered };
}

function createDefaultBrowser({
  platform = process.platform, execPath, appPath, development = false, registry, openSettings,
} = {}) {
  if (platform !== 'win32') {
    const unsupported = () => { throw Object.assign(new Error('当前系统不支持设置默认浏览器。'), { code: 'UNSUPPORTED' }); };
    return {
      supported: false,
      status: () => ({ supported: false, isDefault: false, registered: false }),
      register: unsupported,
      openSettings: async () => unsupported(),
    };
  }
  const windowsRegistry = registry ?? createWindowsRegistry();
  const options = { execPath, appPath, development };
  const command = buildOpenCommand(options);
  return {
    supported: true,
    status: () => ({ supported: true, ...defaultBrowserStatus(windowsRegistry, command) }),
    register: () => registerWindowsDefaultBrowser(windowsRegistry, options),
    openSettings: async () => {
      if (!openSettings) throw new Error('缺少打开系统设置的接口。');
      await openSettings(DEFAULT_APPS_URI);
    },
  };
}

function urlsFromCommandLine(commandLine) {
  if (!Array.isArray(commandLine)) return [];
  const urls = [];
  for (const arg of commandLine) {
    if (typeof arg !== 'string') continue;
    const url = httpUrl(arg.trim());
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

module.exports = {
  APP_NAME,
  PROG_ID,
  DEFAULT_APPS_URI,
  buildOpenCommand,
  createWindowsRegistry,
  parseRegistryValue,
  registerWindowsDefaultBrowser,
  createDefaultBrowser,
  urlsFromCommandLine,
};
