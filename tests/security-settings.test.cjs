const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DNS_PROVIDERS,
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
} = require('../src/main/security-settings');

function main() {
  // 默认设置：HTTPS 优先与防跟踪信号默认开启，DoH、第三方 Cookie 拦截与退出清理默认关闭。
  assert.deepStrictEqual(defaultSecuritySettings(), {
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
  });

  // 非法字段回退默认值，合法字段保留。
  assert.deepStrictEqual(normalizeSecuritySettings(null), defaultSecuritySettings());
  assert.deepStrictEqual(normalizeSecuritySettings({
    httpsFirst: 'yes', dnsMode: 'fast', dnsProvider: 'evil', sendDnt: 0, clearOnExit: 'true',
  }), defaultSecuritySettings());
  assert.deepStrictEqual(normalizeSecuritySettings({
    httpsFirst: false, dnsMode: 'secure', dnsProvider: 'alidns', sendDnt: false,
    blockThirdPartyCookies: true, clearOnExit: true, clearCacheOnExit: false,
    clearCookiesOnExit: false, clearHistoryOnExit: true, passwordAutofill: false, passwordSavePrompt: false,
  }), {
    httpsFirst: false,
    dnsMode: 'secure',
    dnsProvider: 'alidns',
    dnsCustomUrl: '',
    sendDnt: false,
    blockThirdPartyCookies: true,
    clearOnExit: true,
    clearCacheOnExit: false,
    clearCookiesOnExit: false,
    clearHistoryOnExit: true,
    passwordAutofill: false,
    passwordSavePrompt: false,
  });

  // 自定义 DoH 地址校验：仅接受 HTTPS、无凭据、无片段且带路径的地址，保留 {?dns} 模板原文。
  assert.strictEqual(normalizeDnsServer('https://dns.example.com/dns-query'), 'https://dns.example.com/dns-query');
  assert.strictEqual(normalizeDnsServer('  https://DNS.Example.com/dns-query  '), 'https://dns.example.com/dns-query');
  assert.strictEqual(normalizeDnsServer('https://dns.example.com/dns-query{?dns}'), 'https://dns.example.com/dns-query{?dns}');
  assert.strictEqual(normalizeDnsServer('http://dns.example.com/dns-query'), '');
  assert.strictEqual(normalizeDnsServer('https://user:pass@dns.example.com/dns-query'), '');
  assert.strictEqual(normalizeDnsServer('https://dns.example.com/'), '');
  assert.strictEqual(normalizeDnsServer('https://dns.example.com/dns-query#frag'), '');
  assert.strictEqual(normalizeDnsServer('https://dns.example.com/dns query'), '');
  assert.strictEqual(normalizeDnsServer('not a url'), '');
  assert.strictEqual(normalizeDnsServer(123), '');

  // 自定义服务商缺少有效地址时回退到默认服务商；有效地址被保留。
  const customValid = normalizeSecuritySettings({ dnsMode: 'secure', dnsProvider: 'custom', dnsCustomUrl: 'https://doh.example.com/query' });
  assert.strictEqual(customValid.dnsProvider, 'custom');
  assert.strictEqual(customValid.dnsCustomUrl, 'https://doh.example.com/query');
  const customInvalid = normalizeSecuritySettings({ dnsMode: 'secure', dnsProvider: 'custom', dnsCustomUrl: 'http://bad' });
  assert.strictEqual(customInvalid.dnsProvider, 'cloudflare');
  assert.strictEqual(customInvalid.dnsCustomUrl, '');

  // Agent 安全设置补丁：支持驼峰与下划线参数，拒绝非法类型、枚举与 DoH 地址。
  const base = defaultSecuritySettings();
  assert.deepStrictEqual(normalizeSecurityPatch({
    httpsFirst: false, dnsMode: 'secure', dnsProvider: 'custom', dnsCustomUrl: ' https://doh.example.com/query ',
    send_dnt: false, block_third_party_cookies: true, clear_on_exit: true, clear_history_on_exit: true,
    password_autofill: false, password_save_prompt: false,
  }, base), {
    patch: {
      httpsFirst: false,
      sendDnt: false,
      blockThirdPartyCookies: true,
      clearOnExit: true,
      clearHistoryOnExit: true,
      passwordAutofill: false,
      passwordSavePrompt: false,
      dnsMode: 'secure',
      dnsProvider: 'custom',
      dnsCustomUrl: 'https://doh.example.com/query',
    },
  });
  assert.deepStrictEqual(normalizeSecurityPatch({ reset: true, httpsFirst: false }, base), { reset: true });
  assert.ok(normalizeSecurityPatch({ httpsFirst: 'yes' }, base).error);
  assert.ok(normalizeSecurityPatch({ dnsMode: 'fast' }, base).error);
  assert.ok(normalizeSecurityPatch({ dnsProvider: 'evil' }, base).error);
  assert.ok(normalizeSecurityPatch({ dnsProvider: 'custom' }, base).error);
  assert.ok(normalizeSecurityPatch({ dnsProvider: 'custom', dnsCustomUrl: 'http://bad' }, base).error);
  assert.ok(normalizeSecurityPatch({ dnsCustomUrl: 'https://bad.example.com/' }, base).error);
  assert.ok(normalizeSecurityPatch({ reset: 'yes' }, base).error);
  assert.ok(normalizeSecurityPatch({}, base).error);
  assert.ok(normalizeSecurityPatch(null, base).error);

  // 已配置自定义 DoH 时，仅修改其他字段不必重复提供地址。
  const customBase = normalizeSecuritySettings({ dnsMode: 'secure', dnsProvider: 'custom', dnsCustomUrl: 'https://doh.example.com/query' });
  assert.deepStrictEqual(normalizeSecurityPatch({ httpsFirst: false }, customBase), { patch: { httpsFirst: false } });

  // 主机解析器配置：关闭时显式禁用 DoH 与内置解析器，开启时携带对应服务器。
  assert.deepStrictEqual(hostResolverConfig({ dnsMode: 'off', dnsProvider: 'cloudflare' }), {
    enableBuiltInResolver: false,
    secureDnsMode: 'off',
    secureDnsServers: [],
  });
  assert.deepStrictEqual(hostResolverConfig({ dnsMode: 'automatic', dnsProvider: 'alidns' }), {
    enableBuiltInResolver: true,
    secureDnsMode: 'automatic',
    secureDnsServers: [DNS_PROVIDERS.alidns],
  });
  assert.deepStrictEqual(hostResolverConfig({ dnsMode: 'secure', dnsProvider: 'custom', dnsCustomUrl: 'https://doh.example.com/dns-query{?dns}' }), {
    enableBuiltInResolver: true,
    secureDnsMode: 'secure',
    secureDnsServers: ['https://doh.example.com/dns-query{?dns}'],
  });

  // HTTPS 升级：普通 HTTP 升级为 HTTPS，80 端口省略，非 80 端口保留，回环地址与非法地址不升级。
  assert.strictEqual(upgradeToHttpsUrl('http://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.strictEqual(upgradeToHttpsUrl('http://example.com:80/path'), 'https://example.com/path');
  assert.strictEqual(upgradeToHttpsUrl('http://example.com:8080/path'), 'https://example.com:8080/path');
  assert.strictEqual(upgradeToHttpsUrl('https://example.com/path'), null);
  assert.strictEqual(upgradeToHttpsUrl('ftp://example.com/file'), null);
  assert.strictEqual(upgradeToHttpsUrl('http://user:pass@example.com/'), null);
  assert.strictEqual(upgradeToHttpsUrl('http://localhost:3000/'), null);
  assert.strictEqual(upgradeToHttpsUrl('http://app.localhost/'), null);
  assert.strictEqual(upgradeToHttpsUrl('http://127.0.0.1:8080/'), null);
  assert.strictEqual(upgradeToHttpsUrl('http://[::1]:8080/'), null);
  assert.strictEqual(upgradeToHttpsUrl('not-a-url'), null);
  assert.strictEqual(upgradeToHttpsUrl(null), null);
  assert.strictEqual(isLoopbackHostname('LOCALHOST'), true);
  assert.strictEqual(isLoopbackHostname('example.com'), false);

  // 第三方判定按可注册域名比较：同站子域为第一方，跨站为第三方。
  assert.strictEqual(isThirdPartyUrl('https://api.example.com/data', 'https://www.example.com/page'), false);
  assert.strictEqual(isThirdPartyUrl('https://example.com/a', 'https://example.com/b'), false);
  assert.strictEqual(isThirdPartyUrl('https://tracker.net/pixel.js', 'https://www.example.com/page'), true);
  assert.strictEqual(isThirdPartyUrl('https://a.co.uk/x', 'https://b.co.uk/y'), true);
  assert.strictEqual(isThirdPartyUrl('https://sub.a.co.uk/x', 'https://other.a.co.uk/y'), false);
  assert.strictEqual(isThirdPartyUrl('http://cdn.site.test/a', 'https://site.test/'), false);
  assert.strictEqual(isThirdPartyUrl('https://192.168.1.2/a', 'https://192.168.1.1/'), true);
  assert.strictEqual(isThirdPartyUrl('not-a-url', 'https://example.com/'), false);
  assert.strictEqual(isThirdPartyUrl('https://tracker.net/a', 'about:blank'), false);

  // 请求头处理：DNT/GPC 覆盖不同大小写的旧值；Cookie 与 Set-Cookie 大小写无关地移除。
  assert.deepStrictEqual(withTrackingSignals({ Accept: '*/*', dnt: '0' }), {
    Accept: '*/*', DNT: '1', 'Sec-GPC': '1',
  });
  assert.deepStrictEqual(withoutRequestCookies({ Cookie: 'a=1', 'cookie': 'b=2', Accept: '*/*' }), { Accept: '*/*' });
  assert.deepStrictEqual(withoutResponseCookies({
    'Set-Cookie': ['a=1'], 'set-cookie': ['b=2'], 'Content-Type': ['text/html'],
  }), { 'Content-Type': ['text/html'] });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-security-'));
  try {
    const file = path.join(dir, 'nested', 'security-settings.json');

    // 文件不存在时返回默认值且不产生错误提示。
    assert.deepStrictEqual(loadSecuritySettings(file), { settings: defaultSecuritySettings(), message: '' });

    // 保存后再读取保持一致的归一化结果。
    const saved = normalizeSecuritySettings({
      httpsFirst: false, dnsMode: 'secure', dnsProvider: 'quad9', blockThirdPartyCookies: true,
      clearOnExit: true, clearHistoryOnExit: true, passwordAutofill: false,
    });
    saveSecuritySettings(file, saved);
    assert.deepStrictEqual(loadSecuritySettings(file), { settings: saved, message: '' });

    // 文件损坏时回退默认值并给出读取失败提示。
    fs.writeFileSync(file, '{ broken', 'utf8');
    const corrupted = loadSecuritySettings(file);
    assert.deepStrictEqual(corrupted.settings, defaultSecuritySettings());
    assert.ok(corrupted.message.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('security-settings tests passed');
}

main();
