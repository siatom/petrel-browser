const { app, safeStorage } = require('electron');
const { t } = require('./i18n');
const {
  defaultSecuritySettings,
  normalizeDnsServer,
  normalizeSecuritySettings,
  hostResolverConfig,
  loadSecuritySettings,
  saveSecuritySettings,
  upgradeToHttpsUrl,
  isThirdPartyUrl,
  withTrackingSignals,
  withoutRequestCookies,
  withoutResponseCookies,
} = require('./security-settings');

const resourcePatterns = ['http://*/*', 'https://*/*'];
const maxHttpsFallbackHosts = 500;

// 浏览器数据与密钥加密依赖系统安全存储；Linux 上 basic_text 后端不视为可用加密。
async function checkEncryptionAvailable() {
  try {
    if (!await safeStorage.isAsyncEncryptionAvailable()) return false;
    return !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
  } catch {
    return false;
  }
}

function createSecurity({ settingsFile, onChange }) {
  const loaded = loadSecuritySettings(settingsFile);
  let settings = loaded.settings;
  let message = loaded.message;
  let encryptionAvailable = false;
  let stateCache;
  // 记录本次会话中无法建立 HTTPS 连接的主机，避免对该主机的每次导航都先失败一次再回退 HTTP。
  const httpsFallbackHosts = new Set();
  const wiredSessions = new WeakSet();
  // 其它模块（如下载模块）的响应头观察者：共享同一个 onHeadersReceived 监听，避免后注册者覆盖安全监听。
  const responseObservers = new WeakMap();

  function notify() {
    onChange?.();
  }

  function applyDns() {
    try {
      app.configureHostResolver(hostResolverConfig(settings));
    } catch {
      message = t('security.error.dnsApplyFailed');
    }
  }

  function update(patch) {
    if (!patch || typeof patch !== 'object') return;
    const source = { ...settings, ...patch };
    if (patch.dnsProvider === 'custom') {
      const candidate = patch.dnsCustomUrl !== undefined ? patch.dnsCustomUrl : settings.dnsCustomUrl;
      const custom = normalizeDnsServer(candidate);
      if (!custom) {
        message = t('security.error.invalidDnsUrl');
        notify();
        return;
      }
      source.dnsCustomUrl = custom;
    }
    const next = normalizeSecuritySettings(source);
    if (JSON.stringify(next) === JSON.stringify(settings)) {
      if (message) {
        message = '';
        notify();
      }
      return;
    }
    const dnsChanged = next.dnsMode !== settings.dnsMode || next.dnsProvider !== settings.dnsProvider || next.dnsCustomUrl !== settings.dnsCustomUrl;
    settings = next;
    message = '';
    if (dnsChanged) applyDns();
    try {
      saveSecuritySettings(settingsFile, settings);
    } catch {
      message = t('security.error.saveFailed');
    }
    notify();
  }

  function reset() {
    settings = defaultSecuritySettings();
    message = '';
    httpsFallbackHosts.clear();
    applyDns();
    try {
      saveSecuritySettings(settingsFile, settings);
    } catch {
      message = t('security.error.saveFailed');
    }
    notify();
  }

  async function refreshEncryption() {
    encryptionAvailable = await checkEncryptionAvailable();
    return encryptionAvailable;
  }

  function topUrlFor(details) {
    try {
      const url = details.frame?.top?.url;
      if (typeof url === 'string' && url) return url;
    } catch {
      // 帧可能已导航或销毁，继续尝试从 webContents 读取顶层地址。
    }
    try {
      const url = details.webContents?.getURL?.();
      if (typeof url === 'string' && url) return url;
    } catch {
      // 页面已销毁时忽略，按未知顶层地址处理。
    }
    return '';
  }

  function isThirdPartyRequest(details) {
    if (!details || details.resourceType === 'mainFrame') return false;
    const topUrl = topUrlFor(details);
    if (!topUrl) return false;
    return isThirdPartyUrl(details.url, topUrl);
  }

  function attachSession(session) {
    if (!session || wiredSessions.has(session)) return;
    wiredSessions.add(session);
    const { webRequest } = session;
    webRequest.onBeforeSendHeaders({ urls: resourcePatterns }, (details, callback) => {
      try {
        let headers = details.requestHeaders ?? {};
        if (settings.sendDnt) headers = withTrackingSignals(headers);
        if (settings.blockThirdPartyCookies && isThirdPartyRequest(details)) headers = withoutRequestCookies(headers);
        callback({ requestHeaders: headers });
      } catch {
        callback({});
      }
    });
    webRequest.onHeadersReceived({ urls: resourcePatterns }, (details, callback) => {
      const observers = responseObservers.get(session);
      if (observers) {
        for (const observer of observers) {
          try {
            observer(details);
          } catch {
            // 观察者异常不得影响响应头处理。
          }
        }
      }
      try {
        const headers = details.responseHeaders;
        if (settings.blockThirdPartyCookies && headers && isThirdPartyRequest(details)) {
          callback({ responseHeaders: withoutResponseCookies(headers) });
          return;
        }
        callback({});
      } catch {
        callback({});
      }
    });
  }

  // 注册响应头观察者，返回取消订阅函数。必须复用 attachSession 的单一 onHeadersReceived 监听，
  // 禁止其它模块自行注册 session.webRequest.onHeadersReceived（Electron 仅保留最后一个监听）。
  function observeResponse(session, handler) {
    if (!session || typeof handler !== 'function') return () => {};
    let observers = responseObservers.get(session);
    if (!observers) {
      observers = new Set();
      responseObservers.set(session, observers);
    }
    observers.add(handler);
    return () => {
      observers.delete(handler);
    };
  }

  function upgradeUrl(url) {
    if (!settings.httpsFirst) return '';
    const upgraded = upgradeToHttpsUrl(url);
    if (!upgraded) return '';
    try {
      if (httpsFallbackHosts.has(new URL(upgraded).hostname.toLowerCase())) return '';
    } catch {
      return '';
    }
    return upgraded;
  }

  function noteHttpsFailure(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') return;
      if (httpsFallbackHosts.size >= maxHttpsFallbackHosts) httpsFallbackHosts.clear();
      httpsFallbackHosts.add(parsed.hostname.toLowerCase());
    } catch {
      // 无法解析的地址无需记录回退主机。
    }
  }

  // 状态快照按内容签名缓存，未变化时返回同一引用，配合主进程字段级 diff 跳过重复下发。
  function snapshot() {
    const signature = JSON.stringify({ settings, message, encryptionAvailable });
    if (stateCache?.signature === signature) return stateCache.value;
    const value = { ...settings, encryptionAvailable, message };
    stateCache = { signature, value };
    return value;
  }

  // 启动时应用已保存的 DNS 设置（含显式关闭 DoH），与后续切换保持一致的配置来源。
  applyDns();

  return {
    settings: () => ({ ...settings }),
    update,
    reset,
    refreshEncryption,
    attachSession,
    observeResponse,
    snapshot,
    upgradeUrl,
    noteHttpsFailure,
  };
}

module.exports = { createSecurity, checkEncryptionAvailable, defaultSecuritySettings };
