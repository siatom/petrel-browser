const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { httpUrl } = require('./address');
const { t } = require('./i18n');

const execFileAsync = promisify(execFile);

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

function defaultExecAsync(file, args) {
  return execFileAsync(file, args, {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  }).then(result => result.stdout);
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

function createWindowsRegistry(exec = defaultExec, execAsync = defaultExecAsync) {
  function queryArgs(key, name) {
    const args = ['query', key];
    if (name === undefined) args.push('/ve');
    else args.push('/v', name);
    return args;
  }
  function addArgs(key, name, data) {
    const args = ['add', key];
    if (name === undefined) args.push('/ve');
    else args.push('/v', name);
    args.push('/t', 'REG_SZ', '/d', data, '/f');
    return args;
  }
  return {
    get(key, name) {
      try {
        return parseRegistryValue(exec('reg.exe', queryArgs(key, name)), name);
      } catch {
        return null;
      }
    },
    async getAsync(key, name) {
      try {
        return parseRegistryValue(await execAsync('reg.exe', queryArgs(key, name)), name);
      } catch {
        return null;
      }
    },
    set(key, name, data) {
      exec('reg.exe', addArgs(key, name, data));
    },
    async setAsync(key, name, data) {
      await execAsync('reg.exe', addArgs(key, name, data));
    },
  };
}

async function registerWindowsDefaultBrowser(registry, options) {
  const command = buildOpenCommand(options);
  const icon = quote(options.execPath) + ',0';
  const entries = [
    [CAPABILITIES_KEY, undefined, APP_NAME],
    [CAPABILITIES_KEY, 'ApplicationName', APP_NAME],
    [CAPABILITIES_KEY, 'ApplicationDescription', t('defaultBrowser.description')],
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
  for (const [key, name, data] of entries) {
    if (registry.setAsync) await registry.setAsync(key, name, data);
    else registry.set(key, name, data);
  }
  return command;
}

// Windows 11 24H2+ 把用户在“默认应用”里的选择写入 UserChoiceLatest，旧的 UserChoice 会保留旧值。
// 先读 UserChoiceLatest，缺失时再回退到旧位置。
function userChoiceKey(protocol, latest) {
  const base = URL_ASSOCIATIONS_KEY + '\\' + protocol;
  return latest ? base + '\\UserChoiceLatest\\ProgId' : base + '\\UserChoice';
}

async function defaultBrowserStatus(registry, command) {
  const read = (key, name) => registry.getAsync ? registry.getAsync(key, name) : Promise.resolve(registry.get(key, name));
  const choice = async protocol => (await read(userChoiceKey(protocol, true), 'ProgId')) || read(userChoiceKey(protocol, false), 'ProgId');
  const [http, https, registeredCommand] = await Promise.all([
    choice('http'),
    choice('https'),
    read(PROG_ID_KEY + '\\shell\\open\\command'),
  ]);
  const isDefault = http?.toLowerCase() === PROG_ID.toLowerCase() && https?.toLowerCase() === PROG_ID.toLowerCase();
  const registered = typeof registeredCommand === 'string' &&
    registeredCommand.trim().toLowerCase() === command.trim().toLowerCase();
  return { isDefault, registered };
}

function createDefaultBrowser({
  platform = process.platform, execPath, appPath, development = false, readonly = development, registry, openSettings,
} = {}) {
  if (platform !== 'win32') {
    const unsupported = () => { throw Object.assign(new Error(t('defaultBrowser.error.unsupported')), { code: 'UNSUPPORTED' }); };
    return {
      supported: false,
      readonly: true,
      status: async () => ({ supported: false, isDefault: false, registered: false, readonly: true }),
      register: unsupported,
      openSettings: async () => unsupported(),
    };
  }
  const windowsRegistry = registry ?? createWindowsRegistry();
  const options = { execPath, appPath, development };
  const command = buildOpenCommand(options);
  const readOnly = Boolean(readonly);
  return {
    supported: true,
    readonly: readOnly,
    status: () => defaultBrowserStatus(windowsRegistry, command).then(status => ({ supported: true, readonly: readOnly, ...status })),
    register: readOnly
      ? async () => { throw Object.assign(new Error(t('defaultBrowser.error.devReadonly')), { code: 'READONLY' }); }
      : () => registerWindowsDefaultBrowser(windowsRegistry, options),
    openSettings: async () => {
      if (!openSettings) throw new Error(t('defaultBrowser.error.missingOpenSettings'));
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
  defaultBrowserStatus,
  createDefaultBrowser,
  urlsFromCommandLine,
};
