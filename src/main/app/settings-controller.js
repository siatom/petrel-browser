'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { defaultFontSettings, isDefaultFontSettings, normalizeFontSettings, loadFontSettings, saveFontSettings, cdpFontSizes, cdpFontFamilies } = require('../font-settings');
const {
  defaultUiSettings, normalizeUiSettings, loadUiSettings, saveUiSettings,
  TAB_BAR_WIDTH_MIN, TAB_BAR_WIDTH_MAX,
} = require('../ui-settings');
const {
  defaultShortcutSettings, loadShortcutSettings, saveShortcutSettings,
  shortcutActionList, setShortcutSetting, resetShortcutSetting,
} = require('../shortcut-settings');
const { defaultPerformanceSettings, normalizePerformanceSettings, loadPerformanceSettings, savePerformanceSettings } = require('../performance-settings');
const { sleepingMemoryMB } = require('../tab-sleep');
const i18n = require('../i18n');
const { t } = i18n;

const tabBarHeight = 42;

function createSettingsController(deps) {
  const {
    app, Menu, nativeTheme, isMac,
    getWindow, getTabs, getPanel, getProfile,
    publish, publishFull, layout, touchTabs, schedulePublish,
    syncBookmarkIconTheme, rebuildApplicationMenu, getFullscreenExit,
  } = deps;

  let themeMessage = '';
  let languageMessage = '';
  let fontSettings = defaultFontSettings();
  let fontSettingsMessage = '';
  let uiSettings = defaultUiSettings();
  let uiMessage = '';
  let shortcutSettings = defaultShortcutSettings();
  let shortcutMessage = '';
  let shortcutSnapshot = null;
  let shortcutCapture = false;
  const fontApplyQueues = new WeakMap();
  let tabBarWidthTimer;

  const performanceSettingsFile = path.join(app.getPath('userData'), 'performance-settings.json');
  const savedPerformance = loadPerformanceSettings(performanceSettingsFile);
  let performanceSettings = savedPerformance.settings;
  const performanceReadFailed = Boolean(savedPerformance.message);
  let performanceMessage = '';
  let performanceCacheSize = 0;
  let performanceCacheClearing = false;
  let performanceCacheMessage = '';
  let performanceMetrics = { memoryMB: 0, cpuPercent: 0, processCount: 0 };
  let performanceMetricsTimer = 0;
  const hardwareAccelerationAtLaunch = performanceSettings.hardwareAcceleration;

  let defaultBrowserService;
  let defaultBrowserState = { supported: false, isDefault: false, registered: false, readonly: false, ready: false };
  let defaultBrowserMessage = '';
  let defaultBrowserOpening = false;
  let defaultBrowserCheck = 0;
  let defaultBrowserCheckedAt = 0;
  let defaultBrowserPoll = 0;
  const defaultBrowserRefreshInterval = 30000;
  const defaultBrowserPollInterval = 2000;
  const defaultBrowserPollDuration = 180000;

function verticalTabBar() {
  return uiSettings.tabBarPosition === 'left';
}

function setTabBarPosition(position) {
  if (!['top', 'left'].includes(position) || uiSettings.tabBarPosition === position) return;
  setUiSettings({ tabBarPosition: position });
}

function setTabBarWidth(value) {
  const width = Number(value);
  if (!Number.isFinite(width)) return;
  const next = Math.min(Math.max(Math.round(width), TAB_BAR_WIDTH_MIN), TAB_BAR_WIDTH_MAX);
  if (next === uiSettings.tabBarWidth) return;
  uiSettings = { ...uiSettings, tabBarWidth: next };
  layout();
  schedulePublish();
  if (tabBarWidthTimer) clearTimeout(tabBarWidthTimer);
  tabBarWidthTimer = setTimeout(() => {
    tabBarWidthTimer = undefined;
    try {
      saveUiSettings(path.join(app.getPath('userData'), 'ui-settings.json'), uiSettings);
    } catch {
      // 宽度保存失败不影响当前布局。
    }
  }, 400);
  tabBarWidthTimer.unref?.();
}

function titleBarOverlay() {
  const dark = nativeTheme.shouldUseDarkColors;
  const vertical = verticalTabBar();
  return {
    color: vertical ? (dark ? '#1d2320' : '#f5f4ee') : (dark ? '#171d1a' : '#e3e5dc'),
    symbolColor: dark ? '#e4ebe4' : '#353c32',
    height: tabBarHeight,
  };
}

function applyTheme() {
  if (!getWindow() || getWindow().isDestroyed()) return;
  const dark = nativeTheme.shouldUseDarkColors;
  syncBookmarkIconTheme(dark);
  getWindow().setBackgroundColor(dark ? '#1d2320' : '#f5f4ee');
  for (const { view } of getTabs().values()) view?.setBackgroundColor(dark ? '#1d2320' : '#f5f4ee');
  if (!isMac) getWindow().setTitleBarOverlay(titleBarOverlay());
  touchTabs();
  publish();
}

function setTheme(mode) {
  if (!['system', 'light', 'dark'].includes(mode)) return;
  const file = path.join(app.getPath('userData'), 'theme-mode');
  try {
    fs.writeFileSync(file + '.tmp', mode, 'utf8');
    fs.renameSync(file + '.tmp', file);
    nativeTheme.themeSource = mode;
    themeMessage = '';
  } catch {
    themeMessage = t('theme.error.saveFailed');
  }
  applyTheme();
}function applyFontSettingsToPage(page, force = false) {
  if (!page || page.isDestroyed()) return;
  // 默认字体已由 webPreferences 生效，避免每次 dom-ready 都 attach CDP 并强制 reflow。
  if (!force && isDefaultFontSettings(fontSettings)) return;
  const previous = fontApplyQueues.get(page) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    if (page.isDestroyed()) return;
    // 若调试器已被其他功能（如 Agent 网络监听）附加，借用现有会话，不要分离。
    let attachedByUs = false;
    try {
      if (!page.debugger.isAttached()) {
        page.debugger.attach('1.3');
        attachedByUs = true;
      }
      await page.debugger.sendCommand('Page.setFontSizes', { fontSizes: cdpFontSizes(fontSettings) });
      await page.debugger.sendCommand('Page.setFontFamilies', { fontFamilies: cdpFontFamilies(fontSettings) });
    } catch {} finally {
      if (attachedByUs && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach();
    }
    if (page.isDestroyed()) return;
    try {
      await page.executeJavaScript(
        "document.documentElement.style.setProperty('--petrel-font-refresh', '1'); document.documentElement.style.removeProperty('--petrel-font-refresh'); void document.documentElement.offsetHeight;",
        true,
      );
    } catch {}
  });
  fontApplyQueues.set(page, next);
  return next;
}

function setFontSettings(value) {
  if (!value || typeof value !== 'object') return;
  const next = normalizeFontSettings({ ...fontSettings, ...value });
  const file = path.join(app.getPath('userData'), 'font-settings.json');
  try {
    saveFontSettings(file, next);
    fontSettingsMessage = '';
  } catch {
    fontSettingsMessage = t('font.error.saveFailed');
  }
  fontSettings = next;
  for (const { view } of getTabs().values()) {
    if (view) void applyFontSettingsToPage(view.webContents, true);
  }
  publish();
}

function uiAppearanceSnapshot() {
  return { ...uiSettings };
}

function shortcutState() {
  if (!shortcutSnapshot) {
    shortcutSnapshot = { items: shortcutActionList(shortcutSettings), message: shortcutMessage };
  }
  return shortcutSnapshot;
}

function shortcutAccelerator(id) {
  const item = shortcutState().items.find(entry => entry.id === id);
  return item ? item.accelerator : '';
}

function shortcutAccelerators() {
  return Object.fromEntries(shortcutState().items.map(entry => [entry.id, entry.accelerator]));
}

function publishShortcutMessage(message) {
  shortcutMessage = message;
  shortcutSnapshot = null;
  publish();
}

function setShortcut(id, accelerator) {
  const result = setShortcutSetting(shortcutSettings, id, accelerator);
  if (!result.ok) {
    const message = result.error === 'conflict'
      ? t('shortcut.error.conflict', { action: t('settings.shortcuts.action.' + result.conflictId) })
      : result.error === 'reserved' ? t('shortcut.error.reserved') : t('shortcut.error.invalid');
    publishShortcutMessage(message);
    return;
  }
  const file = path.join(app.getPath('userData'), 'shortcut-settings.json');
  let message = '';
  try {
    saveShortcutSettings(file, result.settings);
  } catch {
    message = t('shortcut.error.saveFailed');
  }
  shortcutSettings = result.settings;
  publishShortcutMessage(message);
}

function resetShortcut(id) {
  const file = path.join(app.getPath('userData'), 'shortcut-settings.json');
  const next = resetShortcutSetting(shortcutSettings, id);
  let message = '';
  try {
    saveShortcutSettings(file, next);
  } catch {
    message = t('shortcut.error.saveFailed');
  }
  shortcutSettings = next;
  publishShortcutMessage(message);
}

function resetAllShortcuts() {
  const file = path.join(app.getPath('userData'), 'shortcut-settings.json');
  const next = defaultShortcutSettings();
  let message = '';
  try {
    saveShortcutSettings(file, next);
  } catch {
    message = t('shortcut.error.saveFailed');
  }
  shortcutSettings = next;
  publishShortcutMessage(message);
}

function setUiSettings(value) {
  if (!value || typeof value !== 'object') return;
  const next = normalizeUiSettings({ ...uiSettings, ...value });
  const file = path.join(app.getPath('userData'), 'ui-settings.json');
  try {
    saveUiSettings(file, next);
    uiMessage = '';
  } catch {
    uiMessage = t('uiFont.error.saveFailed');
  }
  const tabBarChanged = next.tabBarPosition !== uiSettings.tabBarPosition;
  uiSettings = next;
  if (tabBarChanged) {
    if (!isMac && getWindow() && !getWindow().isDestroyed()) getWindow().setTitleBarOverlay(titleBarOverlay());
    layout();
  }
  publish();
}

function countSleepingTabs() {
  let count = 0;
  for (const tab of getTabs().values()) if (tab.sleeping) count++;
  return count;
}

function performanceSummary() {
  return {
    hardwareAcceleration: performanceSettings.hardwareAcceleration,
    hardwareAccelerationActive: hardwareAccelerationAtLaunch,
    restartRequired: performanceSettings.hardwareAcceleration !== hardwareAccelerationAtLaunch,
    backgroundThrottling: performanceSettings.backgroundThrottling,
    tabSleep: performanceSettings.tabSleep,
    tabSleepMinutes: performanceSettings.tabSleepMinutes,
    sleepingTabs: countSleepingTabs(),
    sleepingSavedMB: sleepingMemoryMB(getTabs().values()),
    memoryMB: performanceMetrics.memoryMB,
    cpuPercent: performanceMetrics.cpuPercent,
    processCount: performanceMetrics.processCount,
  };
}

function performanceSnapshot() {
  // 消息保存的是文案键而非翻译结果，切换界面语言后重新翻译即可同步更新提示。
  return {
    ...performanceSummary(),
    cacheSize: performanceCacheSize,
    cacheClearing: performanceCacheClearing,
    message: performanceMessage ? t(performanceMessage) : '',
    cacheMessage: performanceCacheMessage ? t(performanceCacheMessage) : '',
  };
}

function setPerformanceSettings(value) {
  if (!value || typeof value !== 'object') return;
  const next = normalizePerformanceSettings({ ...performanceSettings, ...value });
  if (next.hardwareAcceleration === performanceSettings.hardwareAcceleration &&
      next.backgroundThrottling === performanceSettings.backgroundThrottling &&
      next.tabSleep === performanceSettings.tabSleep &&
      next.tabSleepMinutes === performanceSettings.tabSleepMinutes) return;
  try {
    savePerformanceSettings(performanceSettingsFile, next);
    performanceMessage = '';
  } catch {
    performanceMessage = 'performance.error.saveFailed';
  }
  performanceSettings = next;
  publish();
}

function samplePerformanceMetrics() {
  try {
    const metrics = app.getAppMetrics();
    let workingSetKB = 0;
    let cpuPercent = 0;
    for (const metric of metrics) {
      workingSetKB += metric.memory?.workingSetSize ?? 0;
      cpuPercent += metric.cpu?.percentCPUUsage ?? 0;
    }
    performanceMetrics = {
      memoryMB: Math.round(workingSetKB / 1024),
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      processCount: metrics.length,
    };
  } catch {
    // 指标不可用时保留上一次采样值
  }
}

function clearTabBarWidthTimer() {
  if (tabBarWidthTimer) {
    clearTimeout(tabBarWidthTimer);
    tabBarWidthTimer = undefined;
  }
}

function stopPerformanceMonitor() {
  if (!performanceMetricsTimer) return;
  clearInterval(performanceMetricsTimer);
  performanceMetricsTimer = 0;
}

// 仅在设置面板打开期间采样并推送资源占用，避免空闲时持续消耗 CPU。
function syncPerformanceMonitor() {
  if (getPanel() !== 'settings') {
    stopPerformanceMonitor();
    return;
  }
  if (performanceMetricsTimer) return;
  samplePerformanceMetrics();
  performanceMetricsTimer = setInterval(() => {
    if (getPanel() !== 'settings') {
      stopPerformanceMonitor();
      return;
    }
    samplePerformanceMetrics();
    publish();
  }, 2000);
  performanceMetricsTimer.unref?.();
}

async function refreshPerformanceCache() {
  if (!getProfile()) return;
  try {
    performanceCacheSize = await getProfile().getCacheSize();
    publish();
  } catch {
    performanceCacheMessage = 'performance.error.cacheSize';
    publish();
  }
}

async function clearPerformanceCache() {
  if (!getProfile() || performanceCacheClearing) return;
  performanceCacheClearing = true;
  performanceCacheMessage = '';
  publish();
  try {
    await getProfile().clearCache();
    performanceCacheSize = await getProfile().getCacheSize();
    performanceCacheMessage = 'performance.cache.cleared';
  } catch {
    performanceCacheMessage = 'performance.error.cacheClear';
  } finally {
    performanceCacheClearing = false;
    publish();
  }
}

function setLanguage(value) {
  const next = i18n.normalizePreference(value);
  if (!next || next === i18n.getPreference()) return;
  const before = i18n.getLanguage();
  if (!i18n.setLanguage(next)) {
    languageMessage = t('settings.language.error');
    publish();
    return;
  }
  languageMessage = '';
  if (i18n.getLanguage() !== before) {
    if (isMac) Menu.setApplicationMenu(rebuildApplicationMenu());
    getFullscreenExit()?.destroy?.();
    for (const { view } of getTabs().values()) view?.webContents.send('i18n:changed');
  }
  publishFull();
}

function stopDefaultBrowserPoll() {
  if (!defaultBrowserPoll) return;
  clearInterval(defaultBrowserPoll);
  defaultBrowserPoll = 0;
}
function startDefaultBrowserPoll() {
  stopDefaultBrowserPoll();
  const started = Date.now();
  defaultBrowserPoll = setInterval(async () => {
    if (getPanel() !== 'settings' || Date.now() - started > defaultBrowserPollDuration) {
      stopDefaultBrowserPoll();
      return;
    }
    await refreshDefaultBrowser(true);
    if (defaultBrowserState.isDefault) stopDefaultBrowserPoll();
  }, defaultBrowserPollInterval);
  defaultBrowserPoll.unref?.();
}
async function refreshDefaultBrowser(force = false) {
  const service = defaultBrowserService;
  if (!service) return;
  if (!force && defaultBrowserState.ready && Date.now() - defaultBrowserCheckedAt < defaultBrowserRefreshInterval) return;
  const check = ++defaultBrowserCheck;
  let status;
  try {
    status = await service.status();
  } catch {
    status = { supported: service.supported, isDefault: false, registered: false, readonly: Boolean(service.readonly) };
  }
  if (check !== defaultBrowserCheck || service !== defaultBrowserService) return;
  defaultBrowserState = { ...status, ready: true };
  defaultBrowserCheckedAt = Date.now();
  if (defaultBrowserState.isDefault) defaultBrowserMessage = '';
  publish();
}

function syncDefaultBrowser() {
  if (!defaultBrowserService || getPanel() !== 'settings') return;
  // 从系统“默认应用”设置切回应用时立即重查，避免 30 秒节流导致状态滞后。
  void refreshDefaultBrowser(true);
}

async function requestDefaultBrowser() {
  if (!defaultBrowserService || defaultBrowserOpening) return;
  if (!defaultBrowserService.supported) {
    defaultBrowserMessage = t('defaultBrowser.error.unsupported');
    publish();
    return;
  }
  if (defaultBrowserService.readonly) {
    defaultBrowserMessage = t('defaultBrowser.error.devReadonly');
    publish();
    return;
  }
  defaultBrowserOpening = true;
  try {
    await defaultBrowserService.register();
  } catch {
    defaultBrowserOpening = false;
    defaultBrowserMessage = t('defaultBrowser.error.registerFailed');
    publish();
    return;
  }
  await refreshDefaultBrowser(true);
  startDefaultBrowserPoll();
  defaultBrowserMessage = t('defaultBrowser.status.registered');
  publish();
  try {
    await defaultBrowserService.openSettings();
  } catch {
    defaultBrowserMessage = t('defaultBrowser.error.openSettingsFailed');
    publish();
  } finally {
    defaultBrowserOpening = false;
  }
}

  function load() {
    performanceMessage = performanceReadFailed ? 'performance.error.readSettings' : '';
    try {
      const saved = fs.readFileSync(path.join(app.getPath('userData'), 'theme-mode'), 'utf8');
      nativeTheme.themeSource = ['system', 'light', 'dark'].includes(saved) ? saved : 'system';
    } catch (error) {
      nativeTheme.themeSource = 'system';
      if (error.code !== 'ENOENT') themeMessage = t('theme.error.readFailed');
    }
    const savedFonts = loadFontSettings(path.join(app.getPath('userData'), 'font-settings.json'));
    fontSettings = savedFonts.settings;
    fontSettingsMessage = savedFonts.message;
    const savedUi = loadUiSettings(path.join(app.getPath('userData'), 'ui-settings.json'));
    uiSettings = savedUi.settings;
    uiMessage = savedUi.message;
    const savedShortcuts = loadShortcutSettings(path.join(app.getPath('userData'), 'shortcut-settings.json'));
    shortcutSettings = savedShortcuts.settings;
    shortcutMessage = savedShortcuts.message;
    shortcutSnapshot = null;
  }

  function initDefaultBrowser(service) {
    defaultBrowserService = service;
  }

  return {
    load,
    initDefaultBrowser,
    get themeMessage() { return themeMessage; },
    get languageMessage() { return languageMessage; },
    get fontSettings() { return fontSettings; },
    get fontSettingsMessage() { return fontSettingsMessage; },
    get uiSettings() { return uiSettings; },
    get uiMessage() { return uiMessage; },
    get shortcutSettings() { return shortcutSettings; },
    get shortcutCapture() { return shortcutCapture; },
    set shortcutCapture(value) { shortcutCapture = value; },
    get performanceSettings() { return performanceSettings; },
    get performanceMessage() { return performanceMessage; },
    get hardwareAccelerationAtLaunch() { return hardwareAccelerationAtLaunch; },
    get defaultBrowserState() { return defaultBrowserState; },
    get defaultBrowserMessage() { return defaultBrowserMessage; },
    verticalTabBar,
    setTabBarPosition,
    setTabBarWidth,
    titleBarOverlay,
    applyTheme,
    setTheme,
    applyFontSettingsToPage,
    setFontSettings,
    uiAppearanceSnapshot,
    shortcutState,
    shortcutAccelerator,
    shortcutAccelerators,
    setShortcut,
    resetShortcut,
    resetAllShortcuts,
    setUiSettings,
    performanceSummary,
    performanceSnapshot,
    setPerformanceSettings,
    stopPerformanceMonitor,
    clearTabBarWidthTimer,
    syncPerformanceMonitor,
    refreshPerformanceCache,
    clearPerformanceCache,
    setLanguage,
    refreshDefaultBrowser,
    syncDefaultBrowser,
    requestDefaultBrowser,
  };
}

module.exports = { createSettingsController };
