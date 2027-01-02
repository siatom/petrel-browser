'use strict';

// 下载引擎控制器：设置 CRUD、探测结果缓存、IPC `download-engines:settings` 处理与候选列表输出。
const fs = require('node:fs');
const path = require('node:path');
const { createEngineRegistry, ENGINE_IDS } = require('../download-engines');
const { normalizeCommand } = require('../download-engines/commands');
const {
  defaultEngineSettings, normalizeEngineSettings, loadEngineSettings, saveEngineSettings,
} = require('../download-engine-settings');

const PATH_LIMIT = 4096;

function createDownloadEnginesController(deps = {}) {
  const { app, t, isTrustedShell } = deps;
  const registry = deps.registry || createEngineRegistry();
  let settings = defaultEngineSettings();
  let settingsMessage = '';
  let settingsFile = '';
  // 探测结果缓存：key = `${id}\u0000${command}`；命令（自定义路径/env）变化即自动 miss，不需要整表失效。
  const probeCache = new Map();

  const labelOf = id => registry.adapters[id]?.label || id;

  function commandFor(id) {
    return registry.commandFor(id, settings);
  }

  function probeKey(id, command) {
    return id + '\u0000' + command;
  }

  async function probe(id, command, { force = false } = {}) {
    const key = probeKey(id, command);
    if (!force && probeCache.has(key)) return probeCache.get(key);
    const result = await registry.check(id, command);
    probeCache.set(key, result);
    return result;
  }

  function buildState(id, command, result) {
    const adapter = registry.adapters[id];
    const custom = settings.paths[id] || '';
    const envVar = adapter.envVar;
    return {
      id,
      label: adapter.label,
      enabled: settings.enabled[id] !== false,
      command,
      resolved: result?.available ? registry.resolveCached(command, adapter) : '',
      custom,
      fromEnv: !custom && !!normalizeCommand(registry.env?.[envVar] || ''),
      envVar,
      available: !!result?.available,
      version: result?.version || '',
      error: result?.error || '',
      checked: !!result,
      supportsCredentials: adapter.supportsCredentials !== false,
    };
  }

  // overrides 里的引擎按「用户刚填写的命令」探测（不落盘），其余命中缓存。
  async function stateFor({ force = false, overrides = {} } = {}) {
    const order = settings.order.slice();
    const resolved = await Promise.all(order.map(async id => {
      const override = overrides[id];
      const command = override || commandFor(id);
      const result = await probe(id, command, { force: force || !!override });
      return [id, command, result];
    }));
    const engines = {};
    for (const [id, command, result] of resolved) engines[id] = buildState(id, command, result);
    return { order, engines, native: { id: 'native', label: 'Chromium' }, message: settingsMessage };
  }

  function persist(next) {
    const normalized = normalizeEngineSettings(next);
    try {
      saveEngineSettings(settingsFile, normalized);
      settings = normalized;
      settingsMessage = '';
      return true;
    } catch {
      settingsMessage = t('downloadEngines.saveFailed');
      return false;
    }
  }

  function isValidPathInput(value) {
    return !(typeof value === 'string' && (value.length > PATH_LIMIT || /[\r\n]/.test(value)));
  }

  async function handle(event, action, value) {
    if (typeof isTrustedShell === 'function' && !isTrustedShell(event)) {
      return { error: t('common.error.notAllowed') };
    }
    const payload = value && typeof value === 'object' ? value : {};
    const id = typeof payload.id === 'string' && ENGINE_IDS.includes(payload.id) ? payload.id : '';
    try {
      if (action === 'read') return { state: await stateFor() };
      if (action === 'refresh') return { state: await stateFor({ force: true }) };
      if (action === 'check') {
        if (!id) return { error: t('downloadEngines.error.unknownEngine') };
        const typed = isValidPathInput(payload.path) ? normalizeCommand(payload.path) : '';
        const command = typed || commandFor(id);
        await probe(id, command, { force: true });
        return { state: await stateFor({ overrides: { [id]: command } }) };
      }
      if (action === 'save-path') {
        if (!id) return { error: t('downloadEngines.error.unknownEngine'), state: await stateFor() };
        if (!isValidPathInput(payload.path)) {
          return { error: t('downloadEngines.error.invalidPath', { engine: labelOf(id) }), state: await stateFor() };
        }
        const next = normalizeCommand(payload.path);
        if (next) {
          const result = await probe(id, next, { force: true });
          if (!result.available) {
            return {
              error: result.error || t('downloadEngines.check.notRecognized', { engine: labelOf(id) }),
              state: await stateFor({ overrides: { [id]: next } }),
            };
          }
        }
        if (!persist({ ...settings, paths: { ...settings.paths, [id]: next } })) {
          return { error: settingsMessage, state: await stateFor() };
        }
        return { state: await stateFor() };
      }
      if (action === 'set-enabled') {
        if (!id) return { error: t('downloadEngines.error.unknownEngine') };
        if (typeof payload.enabled !== 'boolean') return { error: t('downloadEngines.error.invalidAction') };
        if (!persist({ ...settings, enabled: { ...settings.enabled, [id]: payload.enabled } })) {
          return { error: settingsMessage, state: await stateFor() };
        }
        return { state: await stateFor() };
      }
      if (action === 'reorder') {
        if (!Array.isArray(payload.order)) return { error: t('downloadEngines.error.invalidAction') };
        if (!persist({ ...settings, order: payload.order })) {
          return { error: settingsMessage, state: await stateFor() };
        }
        return { state: await stateFor() };
      }
      if (action === 'reset') {
        probeCache.clear();
        if (!persist(defaultEngineSettings())) return { error: settingsMessage, state: await stateFor({ force: true }) };
        return { state: await stateFor({ force: true }) };
      }
      return { error: t('downloadEngines.error.invalidAction') };
    } catch {
      return { error: t('downloadEngines.saveFailed') };
    }
  }

  // 启动加载：首次运行/升级时把旧 userData/aria2c-path 迁移进 download-engines.json 并删除旧文件。
  function load() {
    const userData = app.getPath('userData');
    settingsFile = path.join(userData, 'download-engines.json');
    const legacyFile = path.join(userData, 'aria2c-path');
    const loaded = loadEngineSettings(settingsFile, { legacyFile });
    settings = loaded.settings;
    settingsMessage = loaded.message;
    if (!loaded.migrated) return;
    try {
      saveEngineSettings(settingsFile, settings);
      if (loaded.legacyFile) fs.rmSync(loaded.legacyFile, { force: true });
    } catch {
      // 写失败：保留旧文件并继续使用内存值，下次启动重试迁移。
    }
  }

  return {
    load,
    handle,
    commandFor,
    candidates: () => registry.candidates(settings),
    get settings() {
      return settings;
    },
  };
}

module.exports = { createDownloadEnginesController };
