'use strict';

// 下载引擎控制器：设置 CRUD、探测结果缓存、IPC `download-engines:settings` 处理与候选列表输出。
const fs = require('node:fs');
const path = require('node:path');
const { createEngineRegistry, ENGINE_IDS } = require('../download-engines');
const { normalizeCommand } = require('../download-engines/commands');
const {
  defaultEngineSettings, normalizeEngineSettings, loadEngineSettings, saveEngineSettings,
} = require('../download-engine-settings');
const { createEngineInstaller } = require('../download-engine-installer');

const PATH_LIMIT = 4096;
const INSTALL_ERROR_KEYS = {
  unsupported: 'downloadEngines.install.error.unsupported',
  download: 'downloadEngines.install.error.download',
  checksum: 'downloadEngines.install.error.checksum',
  archive: 'downloadEngines.install.error.archive',
  write: 'downloadEngines.install.error.write',
};

function createDownloadEnginesController(deps = {}) {
  const { app, t, isTrustedShell } = deps;
  const registry = deps.registry || createEngineRegistry();
  const installer = deps.installer || createEngineInstaller({
    userDataPath: () => app.getPath('userData'),
    platform: deps.platform || process.platform,
    arch: deps.arch || process.arch,
  });
  const installing = new Set();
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
      installable: installer.supported(id),
    };
  }

  // probes：调用方刚探测过的结果（{ [id]: { command, result } }），直接复用，避免同一次操作重复 spawn。
  // 其余引擎按当前设置解析命令并命中缓存（force=true 时才重新探测）。
  async function stateFor({ force = false, probes = {} } = {}) {
    const order = settings.order.slice();
    const resolved = await Promise.all(order.map(async id => {
      const preset = probes[id];
      if (preset) return [id, preset.command, preset.result];
      const command = commandFor(id);
      const result = await probe(id, command, { force });
      return [id, command, result];
    }));
    const engines = {};
    for (const [id, command, result] of resolved) engines[id] = buildState(id, command, result);
    return { order, engines, native: { id: 'native', label: 'Chromium' }, message: settingsMessage };
  }

  function persist(next) {
    const normalized = normalizeEngineSettings(next);
    if (!settingsFile) {
      // 尚未 load()（没有落盘路径）：直接拒绝，避免把 .tmp 写进进程 CWD。
      settingsMessage = t('downloadEngines.saveFailed');
      return false;
    }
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
    if (typeof isTrustedShell !== 'function' || !isTrustedShell(event)) {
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
        const result = await probe(id, command, { force: true });
        // 复用这一次探测结果，不再 force 二次探测（适配器一次 check 最多 spawn 一次）。
        return { state: await stateFor({ probes: { [id]: { command, result } } }) };
      }
      if (action === 'save-path') {
        if (!id) return { error: t('downloadEngines.error.unknownEngine'), state: await stateFor() };
        if (!isValidPathInput(payload.path)) {
          return { error: t('downloadEngines.error.invalidPath', { engine: labelOf(id) }), state: await stateFor() };
        }
        const next = normalizeCommand(payload.path);
        const probes = {};
        if (next) {
          const result = await probe(id, next, { force: true });
          probes[id] = { command: next, result };
          if (!result.available) {
            return {
              error: result.error || t('downloadEngines.check.notRecognized', { engine: labelOf(id) }),
              state: await stateFor({ probes }),
            };
          }
        }
        if (!persist({ ...settings, paths: { ...settings.paths, [id]: next } })) {
          return { error: settingsMessage, state: await stateFor({ probes }) };
        }
        // 合法路径刚探测过：直接复用那次结果，不再对同一命令重复探测。
        return { state: await stateFor({ probes }) };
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
      if (action === 'install') {
        if (!id) return { error: t('downloadEngines.error.unknownEngine') };
        const label = labelOf(id);
        if (installing.has(id)) return { error: t('downloadEngines.install.busy', { engine: label }) };
        if (!installer.supported(id)) {
          return { error: t('downloadEngines.install.error.unsupported', { engine: label }), state: await stateFor() };
        }
        installing.add(id);
        try {
          let installed;
          try {
            installed = await installer.install(id);
          } catch (error) {
            const key = INSTALL_ERROR_KEYS[error && error.code] || 'downloadEngines.install.error.write';
            return { error: t(key, { engine: label }), state: await stateFor() };
          }
          const command = installed && typeof installed.executablePath === 'string' ? installed.executablePath : '';
          if (!command) {
            return { error: t('downloadEngines.install.error.write', { engine: label }), state: await stateFor() };
          }
          const result = await probe(id, command, { force: true });
          const probes = { [id]: { command, result } };
          if (!result.available) {
            return {
              error: t('downloadEngines.install.error.verify', { engine: label }),
              state: await stateFor({ probes }),
            };
          }
          if (!persist({ ...settings, paths: { ...settings.paths, [id]: command } })) {
            return { error: settingsMessage, state: await stateFor({ probes }) };
          }
          return { state: await stateFor({ probes }) };
        } finally {
          installing.delete(id);
        }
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
