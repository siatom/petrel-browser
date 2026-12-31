'use strict';

// A4 内置 Provider 汇总入口：console / storage / network / tabs / downloads。
//
// 设计约束（docs/agent-context-adr.md D5/D7、agent-todo.md §4 A4）：
// - 只创建与注册，不启动、不订阅：注册完成后注册表 stats().started === 0、
//   subscriptions === 0，空闲零开销（PF1）；事件总线也因无订阅者保持惰性；
// - 固定顺序 [console, storage, network, tabs, downloads]，全部 autoActivate=false
//   （常驻采集默认关闭，由调用方按需 registry.start(id, ctx) 开启）；
// - 依赖注入：deps 提供真实外部依赖（readStorage / captureTab / releaseSnapshot /
//   externalize / redact / redactUrl / now），options 按 provider 分段提供调优配置
//   （options.console / options.storage / options.network / options.tabs / options.downloads）；
//   模块本身不 require electron，未注入依赖时各 Provider 仍可安全创建与注册（只是不采集）；
// - 重复注册：registry 已存在同名 id 时安全跳过（不覆盖既有 Provider），本次为该 id 创建的
//   多余实例立即 dispose，避免悬挂状态。

const { validateProvider } = require('./index');
const { createConsoleProvider } = require('./console');
const { createStorageProvider } = require('./storage');
const { createNetworkProvider } = require('./network');
const { createTabsProvider } = require('./tabs');
const { createDownloadsProvider } = require('./downloads');

const PROVIDER_ORDER = Object.freeze(['console', 'storage', 'network', 'tabs', 'downloads']);

function asObject(value) {
  return value && typeof value === 'object' ? value : {};
}

// 每个 Provider 的配置合并：options.<id> 为基线，deps 中对应函数优先（依赖注入以 deps 为准）。
function consoleConfig(deps, options) {
  const cfg = { ...asObject(options.console) };
  if (typeof deps.redact === 'function') cfg.redact = deps.redact;
  if (typeof deps.now === 'function') cfg.now = deps.now;
  return cfg;
}

function storageConfig(deps, options) {
  const cfg = { ...asObject(options.storage) };
  if (typeof deps.readStorage === 'function') cfg.readStorage = deps.readStorage;
  if (typeof deps.now === 'function') cfg.now = deps.now;
  return cfg;
}

function networkConfig(deps, options) {
  const cfg = { ...asObject(options.network) };
  if (typeof deps.externalize === 'function') cfg.externalize = deps.externalize;
  if (typeof deps.redactUrl === 'function') cfg.redactUrl = deps.redactUrl;
  if (typeof deps.now === 'function') cfg.now = deps.now;
  return cfg;
}

function tabsConfig(deps, options) {
  const cfg = { ...asObject(options.tabs) };
  if (typeof deps.captureTab === 'function') cfg.captureTab = deps.captureTab;
  if (typeof deps.releaseSnapshot === 'function') cfg.releaseSnapshot = deps.releaseSnapshot;
  if (typeof deps.now === 'function') cfg.now = deps.now;
  return cfg;
}

function downloadsConfig(deps, options) {
  const cfg = { ...asObject(options.downloads) };
  if (typeof deps.redact === 'function') cfg.redact = deps.redact;
  if (typeof deps.redactUrl === 'function') cfg.redactUrl = deps.redactUrl;
  if (typeof deps.now === 'function') cfg.now = deps.now;
  return cfg;
}

/**
 * 创建内置 Provider 实例（未注册、未启动）。
 * @param {Object} [deps] 外部依赖注入：{ readStorage, captureTab, releaseSnapshot, externalize, redact, redactUrl, now }
 * @param {Object} [options] 分段配置：{ console, storage, network, tabs, downloads }
 * @returns {import('./index').ContextProvider[]} 固定顺序 [console, storage, network, tabs, downloads]
 */
function createBuiltinProviders(deps = {}, options = {}) {
  const d = asObject(deps);
  const o = asObject(options);
  const providers = [
    createConsoleProvider(consoleConfig(d, o)),
    createStorageProvider(storageConfig(d, o)),
    createNetworkProvider(networkConfig(d, o)),
    createTabsProvider(tabsConfig(d, o)),
    createDownloadsProvider(downloadsConfig(d, o)),
  ];
  for (const provider of providers) validateProvider(provider);
  return providers;
}

/**
 * 把内置 Provider 注册进 provider 注册表（只注册不启动，保持零开销）。
 * @param {ReturnType<import('./index').createProviderRegistry>} registry createProviderRegistry 返回的注册表
 * @param {Object} [deps] 同 createBuiltinProviders
 * @param {Object} [options] 同 createBuiltinProviders
 * @returns {{ ids: string[], descriptors: Array<object> }} 本次实际新注册的 id 与描述符（已存在同名 id 的跳过）
 */
function registerBuiltinProviders(registry, deps = {}, options = {}) {
  if (!registry || typeof registry.register !== 'function' || typeof registry.has !== 'function') {
    throw new TypeError('registerBuiltinProviders: registry must be created by createProviderRegistry');
  }
  const providers = createBuiltinProviders(deps, options);
  const ids = [];
  const descriptors = [];
  for (const provider of providers) {
    if (registry.has(provider.id)) {
      // 同名 id 已注册：跳过，不覆盖既有实例；释放本次创建的多余实例。
      try { provider.dispose(); } catch { /* 释放异常不阻断其余注册 */ }
      continue;
    }
    const descriptor = registry.register(provider);
    ids.push(provider.id);
    descriptors.push(descriptor);
  }
  return { ids, descriptors };
}

module.exports = {
  PROVIDER_ORDER,
  createBuiltinProviders,
  registerBuiltinProviders,
};
