const fs = require('node:fs');
const path = require('node:path');
const { getDomain } = require('tldts');
const { t } = require('./i18n');

const DNS_MODES = ['off', 'automatic', 'secure'];
const DNS_PROVIDERS = {
  cloudflare: 'https://cloudflare-dns.com/dns-query',
  google: 'https://dns.google/dns-query',
  quad9: 'https://dns.quad9.net/dns-query',
  alidns: 'https://dns.alidns.com/dns-query',
  dnspod: 'https://doh.pub/dns-query',
};
const DNS_PROVIDER_IDS = [...Object.keys(DNS_PROVIDERS), 'custom'];
const PROVIDER_LABELS = { cloudflare: 'Cloudflare', google: 'Google', quad9: 'Quad9', alidns: 'AliDNS', dnspod: 'DNSPod' };

function defaultSecuritySettings() {
  return {
    httpsFirst: true,
    dnsMode: 'off',
    dnsProvider: 'cloudflare',
    dnsCustomUrl: '',
    sendDnt: true,
    blockThirdPartyCookies: false,
    clearOnExit: false,
    clearCacheOnExit: true,
    clearCookiesOnExit: true,
    clearHistoryOnExit: false,
    passwordAutofill: true,
    passwordSavePrompt: true,
  };
}

// 仅接受 HTTPS 的 RFC 8484 模板地址；保留 {?dns} 模板原文，其余地址做标准 URL 归一化。
function normalizeDnsServer(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\s\r\n]/.test(trimmed) || trimmed.includes('#')) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return '';
    if (/^https:\/\/[^/]+\/.+\{\?dns\}$/.test(trimmed)) return trimmed;
    if (url.pathname === '/' || url.pathname === '') return '';
    return url.href;
  } catch {
    return '';
  }
}

function normalizeSecuritySettings(value) {
  const base = defaultSecuritySettings();
  const source = value && typeof value === 'object' ? value : {};
  const flag = key => (typeof source[key] === 'boolean' ? source[key] : base[key]);
  let dnsProvider = DNS_PROVIDER_IDS.includes(source.dnsProvider) ? source.dnsProvider : base.dnsProvider;
  const dnsCustomUrl = normalizeDnsServer(source.dnsCustomUrl);
  if (dnsProvider === 'custom' && !dnsCustomUrl) dnsProvider = base.dnsProvider;
  return {
    httpsFirst: flag('httpsFirst'),
    dnsMode: DNS_MODES.includes(source.dnsMode) ? source.dnsMode : base.dnsMode,
    dnsProvider,
    dnsCustomUrl,
    sendDnt: flag('sendDnt'),
    blockThirdPartyCookies: flag('blockThirdPartyCookies'),
    clearOnExit: flag('clearOnExit'),
    clearCacheOnExit: flag('clearCacheOnExit'),
    clearCookiesOnExit: flag('clearCookiesOnExit'),
    clearHistoryOnExit: flag('clearHistoryOnExit'),
    passwordAutofill: flag('passwordAutofill'),
    passwordSavePrompt: flag('passwordSavePrompt'),
  };
}

const BOOLEAN_SECURITY_FIELDS = [
  'httpsFirst', 'sendDnt', 'blockThirdPartyCookies',
  'clearOnExit', 'clearCacheOnExit', 'clearCookiesOnExit', 'clearHistoryOnExit',
  'passwordAutofill', 'passwordSavePrompt',
];

function toSnakeCase(key) {
  return key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase());
}

// 校验并归一化 Agent 传入的安全设置补丁：支持驼峰与下划线参数，拒绝未知类型与非法 DoH 地址。
function normalizeSecurityPatch(input, current) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: '参数格式无效' };
  if (input.reset !== undefined) {
    if (typeof input.reset !== 'boolean') return { error: 'reset 必须是布尔值' };
    if (input.reset) return { reset: true };
  }
  const base = normalizeSecuritySettings(current);
  const patch = {};
  for (const key of BOOLEAN_SECURITY_FIELDS) {
    const raw = input[key] !== undefined ? input[key] : input[toSnakeCase(key)];
    if (raw === undefined) continue;
    if (typeof raw !== 'boolean') return { error: key + ' 必须是布尔值' };
    patch[key] = raw;
  }
  if (input.dnsMode !== undefined) {
    if (!DNS_MODES.includes(input.dnsMode)) return { error: 'dnsMode 只能是 off、automatic 或 secure' };
    patch.dnsMode = input.dnsMode;
  }
  if (input.dnsProvider !== undefined) {
    if (!DNS_PROVIDER_IDS.includes(input.dnsProvider)) return { error: 'dnsProvider 只能是 ' + DNS_PROVIDER_IDS.join('、') };
    patch.dnsProvider = input.dnsProvider;
  }
  if (input.dnsCustomUrl !== undefined) {
    if (typeof input.dnsCustomUrl !== 'string') return { error: 'dnsCustomUrl 必须是字符串' };
    const customUrl = normalizeDnsServer(input.dnsCustomUrl);
    if (!customUrl) return { error: 'dnsCustomUrl 必须是以 https:// 开头且包含路径的有效 DoH 地址' };
    patch.dnsCustomUrl = customUrl;
  }
  const provider = patch.dnsProvider ?? base.dnsProvider;
  if (provider === 'custom') {
    const candidate = patch.dnsCustomUrl !== undefined ? patch.dnsCustomUrl : base.dnsCustomUrl;
    if (!normalizeDnsServer(candidate)) return { error: '使用自定义 DNS 时需要提供有效的 dnsCustomUrl（以 https:// 开头且包含路径）' };
  }
  if (!Object.keys(patch).length) return { error: '没有提供要修改的安全选项' };
  return { patch };
}

function hostResolverConfig(settings) {
  const value = normalizeSecuritySettings(settings);
  const enabled = value.dnsMode !== 'off';
  const server = value.dnsProvider === 'custom' ? value.dnsCustomUrl : DNS_PROVIDERS[value.dnsProvider];
  return {
    enableBuiltInResolver: enabled,
    secureDnsMode: value.dnsMode,
    secureDnsServers: enabled && server ? [server] : [],
  };
}

function loadSecuritySettings(file) {
  try {
    return { settings: normalizeSecuritySettings(JSON.parse(fs.readFileSync(file, 'utf8'))), message: '' };
  } catch (error) {
    return {
      settings: defaultSecuritySettings(),
      message: error.code === 'ENOENT' ? '' : t('security.error.readFailed'),
    };
  }
}

function saveSecuritySettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

// 将普通 HTTP 地址升级为 HTTPS，跳过本机回环地址与带凭据的地址。
function upgradeToHttpsUrl(value) {
  if (typeof value !== 'string') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || url.username || url.password) return null;
  if (isLoopbackHostname(url.hostname)) return null;
  url.protocol = 'https:';
  if (url.port === '80') url.port = '';
  return url.href;
}

const domainCache = new Map();

function registrableDomain(hostname) {
  if (!hostname) return '';
  const cached = domainCache.get(hostname);
  if (cached !== undefined) return cached;
  let domain;
  try {
    domain = getDomain(hostname, { allowPrivateDomains: true }) || hostname;
  } catch {
    domain = hostname;
  }
  if (domainCache.size >= 2000) domainCache.clear();
  domainCache.set(hostname, domain);
  return domain;
}

function isThirdPartyUrl(targetUrl, topUrl) {
  let target;
  let top;
  try {
    target = new URL(targetUrl);
    top = new URL(topUrl);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(target.protocol) || !/^https?:$/.test(top.protocol)) return false;
  if (!target.hostname || !top.hostname) return false;
  if (target.hostname === top.hostname) return false;
  return registrableDomain(target.hostname) !== registrableDomain(top.hostname);
}

// 以下请求头处理函数直接原地修改 Electron 传入的请求头对象，避免每个子资源请求都复制一份请求头。
function withTrackingSignals(headers) {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'dnt' || lower === 'sec-gpc') delete headers[key];
  }
  headers.DNT = '1';
  headers['Sec-GPC'] = '1';
  return headers;
}

function withoutRequestCookies(headers) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'cookie') delete headers[key];
  }
  return headers;
}

function withoutResponseCookies(headers) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'set-cookie') delete headers[key];
  }
  return headers;
}

module.exports = {
  DNS_MODES,
  DNS_PROVIDERS,
  DNS_PROVIDER_IDS,
  PROVIDER_LABELS,
  defaultSecuritySettings,
  normalizeDnsServer,
  normalizeSecuritySettings,
  normalizeSecurityPatch,
  hostResolverConfig,
  loadSecuritySettings,
  saveSecuritySettings,
  isLoopbackHostname,
  upgradeToHttpsUrl,
  isThirdPartyUrl,
  withTrackingSignals,
  withoutRequestCookies,
  withoutResponseCookies,
};
