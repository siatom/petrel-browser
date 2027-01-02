const { app, BrowserWindow, Menu, WebContentsView, clipboard, dialog, ipcMain, nativeImage, nativeTheme, protocol, screen, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { createPrivateSessions } = require('./private-sessions');
const { createDownloads, checkAria2, normalizeAria2Command, resolveAria2Command } = require('./downloads');
const { exportBookmarks, importBookmarks, bookmarkIcon } = require('./bookmark-html');
const { openPasswords, passwordOrigin } = require('./passwords');
const { exportPasswordsCsv, parsePasswordsCsv } = require('./password-csv');
const { createIconLoader, trackIconRedirects } = require('./page-icons');
const { syncMissingBookmarkIcons } = require('./bookmark-icon-sync');
const { checkBookmarkLinks, invalidBookmarkKeys } = require('./bookmark-links');
const { clearBrowsingData } = require('./browsing-data');
const { openHistory } = require('./history');
const { HISTORY_RANGE_MINUTES, parseAgentTime, historyRangeFilter } = require('./history-range');
const { openTranslation } = require('./translation');
// P3 / PF7 启动路径懒加载：agent.js / ai.js / 策略动作 / 页面快照模块体积较大或会连带加载其它模块，
// 不在模块顶层 require；只在真正打开侧栏、发消息或读取快照缓存时按需 require（见 ensureAgent / openAI 调用点）。
const { menuItem, menuIconDataUrl } = require('./menu-icons');
const { createPageControls } = require('./page-controls');
const { createAddressSuggestions } = require('./address-suggestions');
const { createToolsMenu } = require('./tools-menu');
const { createTabMenu } = require('./tab-menu');
const { createBookmarkMenu } = require('./bookmark-menu');
const { createBookmarkQuick } = require('./bookmark-quick');
const { createPrintDialog } = require('./print-dialog');
const { createSiteControls } = require('./site-controls');
const { createAdblockPopup } = require('./adblock-popup');
const { createFindPopup } = require('./find-popup');
const { createAdBlock } = require('./adblock');
const { createFullscreenExit } = require('./fullscreen-exit');
const { applyPagePermissionPolicy, isDocumentPictureInPictureRequest } = require('./page-capabilities');
const { openDocumentPictureInPicture, closeDocumentPictureInPicture, closeAllDocumentPictureInPicture } = require('./document-pip');
const { readerState, canReadPage } = require('./reader');
const { defaultFontSettings, isDefaultFontSettings, normalizeFontSettings, loadFontSettings, saveFontSettings, fontWebPreferences, cdpFontSizes, cdpFontFamilies } = require('./font-settings');
const { listSystemFonts } = require('./font-list');
const {
  defaultUiSettings, normalizeUiSettings, loadUiSettings, saveUiSettings,
  TAB_BAR_WIDTH_MIN, TAB_BAR_WIDTH_MAX,
} = require('./ui-settings');
const {
  defaultShortcutSettings, loadShortcutSettings, saveShortcutSettings,
  shortcutActionList, shortcutActionForInput, setShortcutSetting, resetShortcutSetting,
} = require('./shortcut-settings');
const { TAB_SLEEP_MINUTES, defaultPerformanceSettings, normalizePerformanceSettings, loadPerformanceSettings, savePerformanceSettings } = require('./performance-settings');
const { defaultSecuritySettings, normalizeSecurityPatch } = require('./security-settings');
const { createSecurity } = require('./security');
const { canSleepTab, idleSleepTabIds, resolveSleepUrl, wakeUrl, rendererMemoryMB, sleepingMemoryMB } = require('./tab-sleep');
const { defaultDownloadSettings, normalizeDownloadSettings, loadDownloadSettings, saveDownloadSettings, isDirectory } = require('./download-settings');
const { ancestors, updateBookmarks, mergeBookmarks, syncBookmarkIcons, bookmarkIconOrigins, associateBookmarkIcons, bookmarkFolderList, bookmarkFolderPath, resolveBookmarkFolder } = require('./bookmarks');
const { bookmarkItems, openBookmarkPopup } = require('./bookmark-popup');
const { hardenWindow, popupBootstrapUrl } = require('./popup-window');
const { httpUrl, address, searchUrl } = require('./address');
const { matchAddressCommands } = require('./address-commands');
const { sendDoubao } = require('./doubao');
const { registerInternalProtocol, updateTabLocation } = require('./internal-navigation');
const { initializeRuntime } = require('./app-runtime');
const { createDefaultBrowser, urlsFromCommandLine } = require('./default-browser');
const { createUpdater } = require('./updater');
const i18n = require('./i18n');
// A1 事件总线：模块加载本身不创建缓冲/定时器，无订阅者时 publish 为 O(1) 空操作。
const { agentEvents, AGENT_EVENTS } = require('./context/events');
// 宿主层纯逻辑（无 electron 依赖、无监听/定时器）：降级快照合并、采集判定、选区换算、事件 payload 规整。
const {
  ENTRY_ICON_BY_ACTION, STORAGE_SUMMARY_SCRIPT, defaultDegradeSnapshot, mergeDegradeState,
  shouldStartCollectors, degradeThresholdsFromPolicy, thresholdsMatch,
  normalizeEntryText, isAgentEntryAction, consoleEventPayload,
  downloadEventPayload, normalizeStorageSnapshot, setActiveTabIdResolver,
} = require('./agent-host');
const { t } = i18n;

// Electron 45 起 clipboard.readText/writeText 为异步（返回 Promise），统一封装兜底，
// 避免菜单模板构建等同步路径直接调用导致 `.trim is not a function` 或未处理拒绝。
async function readClipboardText() {
  try {
    const text = await clipboard.readText();
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

function writeClipboardText(text) {
  try {
    Promise.resolve(clipboard.writeText(String(text ?? ''))).catch(() => {});
  } catch {}
}

protocol.registerSchemesAsPrivileged([{ scheme: 'petrel', privileges: { standard: true, secure: true } }]);

const isMac = process.platform === 'darwin';
const pendingExternalUrls = [];
const primaryInstance = initializeRuntime({
  app,
  development: !app.isPackaged && process.argv.includes('--dev'),
  onSecondInstance: commandLine => {
    const urls = urlsFromCommandLine(commandLine);
    if (!window || window.isDestroyed()) {
      pendingExternalUrls.push(...urls);
      return;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    for (const [index, url] of urls.entries()) createTab(url, index === urls.length - 1);
  },
});
if (primaryInstance) pendingExternalUrls.push(...urlsFromCommandLine(process.argv));

// 硬件加速必须在 ready 之前决定，因此在模块初始化阶段读取性能设置文件。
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
let sleepScanTimer = 0;
// 记录本次启动实际生效的硬件加速开关，用于判断是否需要重启。
const hardwareAccelerationAtLaunch = performanceSettings.hardwareAcceleration;
if (!hardwareAccelerationAtLaunch) app.disableHardwareAcceleration();

const windowIcon = path.join(__dirname, process.platform === 'win32'
  ? '../../assets/branding/petrel.ico'
  : '../../assets/branding/petrel-icon.png');
const tabBarHeight = 42;
const toolbarHeight = 46;
const chromeHeight = tabBarHeight + toolbarHeight;
const bookmarkBarHeight = 33;
const tabs = new Map();
const closedTabs = [];
const internalPages = new Map([
  ['passwords', 'internal.passwords'], ['bookmarks', 'internal.bookmarks'], ['ai', 'internal.ai'], ['translation', 'internal.translation'],
  ['history', 'internal.history'], ['downloads', 'internal.downloads'], ['settings', 'internal.settings'], ['engines', 'internal.engines'],
  ['about', 'internal.about'],
]);
const internalPageIcons = new Map([
  ['passwords', 'key-round'], ['bookmarks', 'bookmark'], ['ai', 'sparkles'], ['translation', 'languages'],
  ['history', 'history'], ['downloads', 'download'], ['settings', 'settings-2'], ['engines', 'send'],
]);
let window;
let profile;
const privateSessions = createPrivateSessions(internalPage, {
  onSession: session => {
    adBlocker?.attachSession(session);
    security?.attachSession(session);
  },
});
let downloads;
let active;
let nextId = 0;
let panel = null;
let htmlFullscreenTab = null;
let dataWindow = null;
let dataTarget = null;
let clearingData = false;
let bookmarks = [];
let iconLoader;
let iconDark;
let bookmarkPath;
let bookmarkMessage = '';
let bookmarkRevision = 0;
let bookmarkIconSyncing = false;
let bookmarkLinkCheck = { checking: false, completed: 0, total: 0, results: [] };
let bookmarkBarMode = 'home';
let bookmarkPopup;
let bookmarkPopupDrag = false;
let popupRendererUrl;
let bookmarkRenaming = false;
let toolsOpen = false;
let pageControls;
let toolsMenu;
let tabMenu;
let tabMenuTargetId = null;
let bookmarkMenu;
let bookmarkMenuTargetKey = null;
let bookmarkMenuAnchor = { x: 0, y: 0 };
let bookmarkQuick;
let bookmarkQuickKey = null;
let bookmarkQuickSession = 0;
let printDialog;
let aboutUpdater;
let siteControls;
let adblockPopup;
let findPopup;
let adBlocker;
let security;
let fullscreenExit;
let fullscreenWatcher;
let addressSuggestions;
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
let downloadSettings = defaultDownloadSettings();
let downloadSettingsMessage = '';
const fontApplyQueues = new WeakMap();
let defaultBrowserService;
let defaultBrowserState = { supported: false, isDefault: false, registered: false, readonly: false, ready: false };
let defaultBrowserMessage = '';
let defaultBrowserOpening = false;
let browsingHistory;
let historyRevision = 0;
let historyMessage = '';
let passwords;
let passwordStatus = 'loading';
let passwordMessage = '';
let passwordOffer;
let offerTimer;
let translation;
let ai;
let aiTesting = false;
let agent;
let agentOpen = false;
let agentSessionStarted = false;
let agentWidth = 380;
let agentPosition = 'right';
let agentWidthTimer;
let tabBarWidthTimer;
const agentMinWidth = 280;
const agentMaxWidth = 680;
const agentMinPageWidth = 360;
let translationStatus = 'loading';
let translationError = '';
const translationRequests = new Map();
let publishTimer;
let agentStateTimer;
let pendingAgentState = null;
// A4/P4/A7 宿主接线状态：全部懒创建（侧栏打开/首次右键 AI 入口时才实例化，启动路径零开销）。
let providerRegistry; // A4 provider 注册表（只注册不启动；start/stop 由 syncCollectors 控制）
let degradeController; // P4 降级控制器（纯状态机，无定时器）
let degradeSignalsAttached = false; // powerMonitor 监听与 lag 采样器是否已挂载（仅侧栏打开期间）
let degradePowerListeners = null;
let lagSampler; // P4 事件循环延迟采样器（仅侧栏打开期间运行）
let runtimeMode; // 懒加载缓存：./context/runtime-mode
let adblockPublishTimer;
let lastPublishedBookmarks;
let lastPublishedTopSites;
let lastPublishedTabs = new Map();
let lastPublishedTabOrder = '';
let lastPublishedControls;
let topSitesCache;
let topSitesTimer;
let resizeTimer;
let showFallbackTimer;
let windowShown = false;
const prewarmTimers = [];
const emptyTopSites = [];
const publishedFields = new Map();
const tabStateTtl = 2000;
const emptyAdblockState = { enabled: true, updating: false, updatedAt: 0, message: '', rules: [], customUrls: [] };

function passwordStatusText() {
  return passwordStatus ? t('passwords.status.' + passwordStatus) : '';
}

function translationStatusText() {
  if (translationStatus === 'error') return translationError;
  return translationStatus === 'loading' ? t('translation.status.loading') : '';
}

async function aiSettings(event, action, value) {
  // AI 设置同时存在于 petrel://ai 与设置的“AI”分类中，两种面板打开时都允许读写。
  if (!trustShell(event) || (panel !== 'ai' && panel !== 'settings')) return { error: t('ai.error.panelClosed') };
  if (!ai) return { error: translationStatusText() };
  try {
    let result;
    if (action === 'read') result = { settings: ai.read() };
    else if (action === 'save') result = { settings: await ai.save(value) };
    else if (action === 'save-provider') result = { settings: await ai.saveProvider(value) };
    else if (action === 'toggle-provider') result = { settings: await ai.setProviderEnabled(value) };
    else if (action === 'remove-provider') result = { settings: await ai.removeProvider(value) };
    else if (action === 'reorder-providers') result = { settings: await ai.reorderProviders(value) };
    else if (action === 'reorder-presets') result = { settings: await ai.reorderPresets(value) };
    else if (action === 'test') {
      if (aiTesting) return { error: t('ai.error.testing') };
      aiTesting = true;
      try { return await ai.test(value); }
      finally { aiTesting = false; }
    } else return { error: t('ai.error.invalidAction') };
    agent?.refresh?.();
    return result;
  } catch (error) {
    return { error: error.code ? t('ai.error.saveFailed') : error.message };
  }
}

function translationPage(event) {
  const page = tabs.get(active)?.view?.webContents;
  return page && event.sender === page && event.senderFrame === page.mainFrame &&
    httpUrl(page.getURL()) && !panel;
}

function aiProviderSummaries() {
  return (ai?.read()?.providers ?? []).map(({ id, name, protocol, enabled, models }) => ({
    id, name, protocol, enabled, models: [...models],
  }));
}

async function translationSettings(event, action, value) {
  // 翻译设置同时存在于 petrel://translation 与设置的“翻译”分类中，两种面板打开时都允许读写。
  if (!trustShell(event) || (panel !== 'translation' && panel !== 'settings')) return { error: t('translation.error.panelClosed') };
  if (!translation) return { error: translationStatusText() };
  try {
    if (action === 'read') {
      const settings = translation.read() ?? { language: '简体中文', palette: 0 };
      return {
        settings: { ...settings, model: ai?.read()?.translation ?? null },
        providers: aiProviderSummaries(),
      };
    }
    if (action !== 'save') return { error: t('translation.error.invalidAction') };
    if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'model')) {
      if (!ai) throw new Error(t('translation.error.aiNotReady'));
      await ai.setTranslation(value.model);
    }
    const settings = await translation.save(value);
    for (const { view } of tabs.values()) view?.webContents.send('translation:palette', settings.palette);
    return {
      settings: { ...settings, model: ai?.read()?.translation ?? null },
      providers: aiProviderSummaries(),
    };
  } catch (error) {
    return { error: error.code ? t('translation.error.saveFailed') : error.message };
  }
}

async function translateParagraph(event, text) {
  if (!translationPage(event)) return { error: t('translation.error.noPage') };
  if (!translation) return { error: translationStatusText() };
  const id = event.sender.id;
  const pending = translationRequests.get(id) ?? 0;
  if (pending >= 4) return { error: t('translation.error.tooMany') };
  translationRequests.set(id, pending + 1);
  try {
    return await translation.translate(text);
  } finally {
    const remaining = (translationRequests.get(id) ?? 1) - 1;
    if (remaining) translationRequests.set(id, remaining);
    else translationRequests.delete(id);
  }
}

function clearOffer() {
  clearTimeout(offerTimer);
  passwordOffer = null;
}

function trustShell(event) {
  return window && !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;
}
async function manageAbout(event, action, value) {
  if (!trustShell(event)) return { error: t('common.error.notAllowed') };
  if (!aboutUpdater) return { error: t('about.error.notReady') };
  return aboutUpdater.handle(action, value);
}

let aria2Path = '';
let aria2PathFile = '';

function aria2Command() {
  return aria2Path || process.env.PETREL_ARIA2C || 'aria2c';
}

function loadAria2Path() {
  aria2PathFile = path.join(app.getPath('userData'), 'aria2c-path');
  try {
    aria2Path = normalizeAria2Command(fs.readFileSync(aria2PathFile, 'utf8'));
  } catch {
    aria2Path = '';
  }
}

function saveAria2Path(value) {
  if (!aria2PathFile) return;
  if (value) {
    fs.mkdirSync(path.dirname(aria2PathFile), { recursive: true });
    fs.writeFileSync(aria2PathFile + '.tmp', value, 'utf8');
    fs.renameSync(aria2PathFile + '.tmp', aria2PathFile);
  } else {
    fs.rmSync(aria2PathFile, { force: true });
  }
  aria2Path = value;
}

async function aria2State(command = aria2Command()) {
  const result = await checkAria2(command);
  return {
    command,
    resolved: result.available ? resolveAria2Command(command) : '',
    custom: aria2Path,
    fromEnv: !aria2Path && !!process.env.PETREL_ARIA2C,
    ...result,
  };
}

async function aria2Settings(event, action, value) {
  if (!trustShell(event) || (panel !== 'downloads' && panel !== 'settings')) return { error: t('aria2.error.panelClosed') };
  try {
    if (action === 'read') return { state: await aria2State() };
    if (action === 'check') {
      const command = normalizeAria2Command(value) || aria2Command();
      return { state: await aria2State(command) };
    }
    if (action === 'save') {
      if (typeof value === 'string' && (value.length > 4096 || /[\r\n]/.test(value))) {
        return { error: t('aria2.error.invalidPath'), state: await aria2State() };
      }
      const next = normalizeAria2Command(value);
      if (next) {
        const check = await checkAria2(next);
        if (!check.available) return { error: check.error, state: await aria2State() };
      }
      saveAria2Path(next);
      return { state: await aria2State() };
    }
    return { error: t('aria2.error.invalidAction') };
  } catch {
    return { error: t('aria2.error.saveFailed') };
  }
}

function downloadSettingsPayload(extra = {}) {
  const systemDirectory = app.getPath('downloads');
  return {
    settings: {
      ...downloadSettings,
      systemDirectory,
      effectiveDirectory: downloadSettings.directory || systemDirectory,
      message: downloadSettingsMessage,
    },
    ...extra,
  };
}

function persistDownloadSettings(next) {
  const normalized = normalizeDownloadSettings(next);
  try {
    saveDownloadSettings(path.join(app.getPath('userData'), 'download-settings.json'), normalized);
    downloadSettings = normalized;
    downloadSettingsMessage = '';
    return true;
  } catch {
    downloadSettingsMessage = t('download.error.saveFailed');
    return false;
  }
}

async function manageDownloadSettings(event, action, value) {
  if (!trustShell(event)) return { error: t('common.error.notAllowed') };
  if (action === 'read') return downloadSettingsPayload();
  if (action === 'save') {
    const source = value && typeof value === 'object' ? value : {};
    const next = { ...downloadSettings };
    if ('ask' in source) next.ask = typeof source.ask === 'boolean' ? source.ask : downloadSettings.ask;
    if ('directory' in source) {
      const directory = normalizeDownloadSettings({ directory: source.directory }).directory;
      if (directory && !isDirectory(directory)) return { error: t('download.error.directoryUnavailable'), ...downloadSettingsPayload() };
      next.directory = directory;
    }
    if (!persistDownloadSettings(next)) return { error: downloadSettingsMessage, ...downloadSettingsPayload() };
    return downloadSettingsPayload();
  }
  if (action === 'choose-directory') {
    let selected = '';
    try {
      const result = await dialog.showOpenDialog(window, {
        title: t('download.dialog.chooseDirectory'),
        defaultPath: downloadSettings.directory || app.getPath('downloads'),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths?.length) return { canceled: true, ...downloadSettingsPayload() };
      selected = result.filePaths[0];
    } catch {
      return { error: t('download.error.openDialogFailed'), ...downloadSettingsPayload() };
    }
    if (!isDirectory(selected)) return { error: t('download.error.directoryUnavailable'), ...downloadSettingsPayload() };
    if (!persistDownloadSettings({ ...downloadSettings, directory: selected })) {
      return { error: downloadSettingsMessage, ...downloadSettingsPayload() };
    }
    return downloadSettingsPayload();
  }
  return { error: t('download.error.invalidAction') };
}

function offerPassword(event, value) {
  if (!security?.settings().passwordSavePrompt) return;
  const page = tabs.get(active)?.view?.webContents;
  const frame = event.senderFrame;
  if (tabs.get(active)?.incognito || !passwords || !page || event.sender !== page || frame !== page.mainFrame || panel || !frame) return;
  const origin = passwordOrigin(frame.url);
  const { username, password } = value ?? {};
  if (!origin || typeof username !== 'string' || username.length > 512 || typeof password !== 'string' ||
      !password || password.length > 4096) return;
  const offer = { origin, username, password };
  if (passwords.matches(offer)) return;
  clearOffer();
  passwordOffer = offer;
  offerTimer = setTimeout(() => {
    clearOffer();
    layout();
    publish();
  }, 60000);
  layout();
  publish();
}

function passwordAutofillFrame(event) {
  const frame = event.senderFrame;
  if (!passwords || !frame || frame !== event.sender.mainFrame) return null;
  const tab = [...tabs.values()].find(item => item.view?.webContents === event.sender);
  if (!tab || tab.incognito || !/^https?:\/\//i.test(frame.url || '')) return null;
  return frame;
}

function passwordAutofillCandidates(event) {
  if (!security?.settings().passwordAutofill) return [];
  const frame = passwordAutofillFrame(event);
  return frame ? passwords.autofillCandidates(frame.url) : [];
}

function passwordAutofillCredential(event, id) {
  if (!security?.settings().passwordAutofill) return null;
  const frame = passwordAutofillFrame(event);
  return frame && typeof id === 'string' ? passwords.autofillCredential(id, frame.url) : null;
}

async function passwordAction(event, action, value) {
  if (!trustShell(event) || !passwords || panel !== 'passwords') return { error: t('passwords.error.unavailable') };
  try {
    if (action === 'read') {
      const password = passwords.read(value);
      return password === undefined ? { error: t('passwords.error.removed') } : { password };
    }
    if (action === 'save') await passwords.save(value ?? {});
    else if (action === 'remove' && typeof value === 'string') await passwords.remove(value);
    passwordMessage = '';
    publish();
    return {};
  } catch (error) {
    return { error: error instanceof Error && !error.code ? error.message : t('passwords.error.saveFailed') };
  }
}

async function importPasswordsFromFile() {
  if (!passwords) return;
  try {
    const result = await dialog.showOpenDialog(window, {
      title: t('passwords.dialog.importTitle'),
      defaultPath: app.getPath('downloads'),
      filters: [{ name: t('passwords.dialog.csvFilter'), extensions: ['csv', 'txt'] }],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths[0]) return;
    const file = result.filePaths[0];
    if ((await fs.promises.stat(file)).size > 16 * 1024 * 1024) throw new Error('password file too large');
    const incoming = parsePasswordsCsv(await fs.promises.readFile(file, 'utf8'));
    passwordStatus = '';
    if (!incoming) {
      passwordMessage = t('passwords.status.importInvalidFormat');
      publish();
      return;
    }
    passwordMessage = t('passwords.status.imported', await passwords.importMany(incoming));
  } catch {
    passwordStatus = '';
    passwordMessage = t('passwords.status.importFailed');
  }
  publish();
}

async function exportPasswords() {
  if (!passwords) return;
  try {
    const result = await dialog.showSaveDialog(window, {
      title: t('passwords.dialog.exportTitle'),
      defaultPath: path.join(app.getPath('downloads'), 'petrel-passwords.csv'),
      filters: [{ name: t('passwords.dialog.csvFilter'), extensions: ['csv'] }],
    });
    if (result.canceled || !result.filePath) return;
    const entries = passwords.exportEntries();
    await fs.promises.writeFile(result.filePath, exportPasswordsCsv(entries), { encoding: 'utf8', mode: 0o600 });
    passwordStatus = '';
    passwordMessage = t('passwords.status.exported', { count: entries.length });
  } catch {
    passwordStatus = '';
    passwordMessage = t('passwords.status.exportFailed');
  }
  publish();
}



function internalPage(value) {
  const url = URL.parse(value);
  const name = url?.hostname.toLowerCase();
  if (!url || url.protocol !== 'petrel:' || !internalPages.has(name) || url.username || url.password ||
      url.port || !['', '/'].includes(url.pathname) || url.search || url.hash) return null;
  return name;
}

function tabAddress(tab) {
  return tab.panel ? 'petrel://' + tab.panel : tab.error || tab.pendingUrl ||
    (tab.sleeping ? tab.sleepUrl : tab.view ? httpUrl(tab.view.webContents.getURL()) : '');
}

function send(channel, data) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, data);
}

function sendDownloads(checkMissing = false) {
  if (!downloads) return;
  // 文件是否存在只在面板打开等显式刷新时检查，避免下载进度刷新时对全部历史记录做同步 stat。
  if (checkMissing) {
    for (const { row } of downloads.values()) {
      if (row.state === 'completed' && row.path) row.missing = !fs.existsSync(row.path);
    }
  }
  send('browser:downloads', [...downloads.values()].map(({ row }) => row));
}

function clearTopSitesCache() {
  topSitesCache = null;
}

function scheduleTopSitesRefresh() {
  if (!browsingHistory || topSitesTimer) return;
  topSitesTimer = setTimeout(() => {
    topSitesTimer = undefined;
    topSitesCache = null;
    schedulePublish();
  }, 300);
}

function currentTopSites() {
  if (!browsingHistory) return emptyTopSites;
  const dark = nativeTheme.shouldUseDarkColors;
  if (topSitesCache && topSitesCache.dark === dark) return topSitesCache.sites;
  try {
    topSitesCache = { dark, sites: browsingHistory.topSites(3, dark) };
  } catch {
    historyMessage = t('history.error.topSites');
    topSitesCache = { dark, sites: emptyTopSites };
  }
  return topSitesCache.sites;
}

function schedulePublish() {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = undefined;
    publish();
  }, 16);
}

// P3 / PF6：Agent 状态快照合并推送（30ms 尾随防抖 + 定时器 unref）。
// 工具结果连发、流式收尾、状态连续变更时只把最新一份 snapshot 发给渲染进程，
// 避免短时间内多次 IPC 与整棵会话状态替换；最终状态最迟 30ms 内必达，侧栏/关闭/退出前可 flushAgentState() 立即送达。
function queueAgentState(state) {
  pendingAgentState = state;
  if (agentStateTimer) return;
  agentStateTimer = setTimeout(() => {
    agentStateTimer = undefined;
    const next = pendingAgentState;
    pendingAgentState = null;
    if (next) send('agent:state', next);
  }, 30);
  agentStateTimer.unref?.();
}

function flushAgentState() {
  if (agentStateTimer) {
    clearTimeout(agentStateTimer);
    agentStateTimer = undefined;
  }
  if (!pendingAgentState) return;
  const next = pendingAgentState;
  pendingAgentState = null;
  send('agent:state', next);
}

function shallowEqual(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(key => left[key] === right[key]);
}

function computeTabState(tab) {
  const { id, view, error } = tab;
  const page = view?.webContents;
  const pageUrl = page?.getURL() ?? '';
  const panelOpen = Boolean(tab.panel);
  const sleeping = Boolean(tab.sleeping);
  const pageTitle = page?.getTitle() || (pageUrl && pageUrl !== 'about:blank' ? pageUrl : '');
  const reader = sleeping ? { readerActive: false, readerAvailable: false } : readerState(tab);
  return {
    id, incognito: tab.incognito, home: tab.home, sleeping,
    sleepMemoryMB: sleeping ? tab.sleepMemoryMB || 0 : 0,
    title: (tab.panel && t(internalPages.get(tab.panel))) ||
      (sleeping ? tab.sleepTitle || tabAddress(tab) || '' : pageTitle) ||
      (tab.incognito ? t('tabs.title.incognito') : t('tabs.title.new')),
    favicon: tab.panel ? (tab.panel === 'about' ? '../assets/branding/petrel-icon.png' : menuIconDataUrl(internalPageIcons.get(tab.panel))) : error ? undefined : tab.home ? '../assets/branding/petrel-icon.png' : tab.favicon,
    muted: !sleeping && page ? page.isAudioMuted() : false,
    url: tabAddress(tab) || pageUrl,
    loading: !tab.panel && !sleeping && Boolean(page?.isLoading()),
    error: tab.panel ? '' : error,
    back: sleeping ? false : panelOpen ? true : page ? page.navigationHistory.canGoBack() : false,
    forward: sleeping ? false : panelOpen ? tab.panelForward.length > 0 : page ? page.navigationHistory.canGoForward() : false,
    ...reader,
    adblockCount: tab.adblockCount,
  };
}

// 标签状态按脏标记缓存：事件处理器调用 touchTab 标脏，另加 TTL 兜底避免漏标导致长期过期。
function tabState(tab) {
  const cached = tab.stateCache;
  if (cached && !tab.stateDirty && Date.now() - cached.at < tabStateTtl) return cached.value;
  const value = computeTabState(tab);
  tab.stateCache = { value, at: Date.now() };
  tab.stateDirty = false;
  return value;
}

function touchTab(tab) {
  if (tab) tab.stateDirty = true;
}

function touchTabs() {
  for (const tab of tabs.values()) tab.stateDirty = true;
}

function aboutSnapshot() {
  if (aboutUpdater) return aboutUpdater.state();
  return {
    version: app.getVersion(), githubUrl: 'https://github.com/siatom/petrel-browser', autoCheck: true,
    status: 'idle', latestVersion: '', releaseUrl: '', assetName: '', canInstall: false, progress: 0, message: '',
  };
}

function securitySnapshot() {
  const base = security ? security.snapshot() : { ...defaultSecuritySettings(), encryptionAvailable: false, message: '' };
  return { ...base, savedPasswords: passwords?.list().length ?? 0 };
}

// 提供给燕灵 Agent 的安全概览：当前生效的防护开关、DNS 配置与加密存储状态。
function agentSecurityState() {
  const base = security ? security.snapshot() : { ...defaultSecuritySettings(), encryptionAvailable: false, message: '' };
  const adblock = adBlocker?.state();
  return {
    httpsFirst: base.httpsFirst,
    dnsMode: base.dnsMode,
    dnsProvider: base.dnsProvider,
    dnsCustomUrl: base.dnsCustomUrl,
    sendDnt: base.sendDnt,
    blockThirdPartyCookies: base.blockThirdPartyCookies,
    clearOnExit: base.clearOnExit,
    clearCacheOnExit: base.clearCacheOnExit,
    clearCookiesOnExit: base.clearCookiesOnExit,
    clearHistoryOnExit: base.clearHistoryOnExit,
    passwordAutofill: base.passwordAutofill,
    passwordSavePrompt: base.passwordSavePrompt,
    encryptionAvailable: base.encryptionAvailable,
    savedPasswords: passwords?.list().length ?? 0,
    adblockEnabled: adblock?.enabled ?? false,
    permissionsBlocked: true,
  };
}

function fieldChanged(key, value, full) {
  if (full) {
    publishedFields.set(key, value);
    return true;
  }
  const previous = publishedFields.get(key);
  if (previous !== undefined) {
    if (previous === value) return false;
    if (previous && value && typeof previous === 'object' && typeof value === 'object' &&
        Array.isArray(previous) === Array.isArray(value) && shallowEqual(previous, value)) return false;
  }
  publishedFields.set(key, value);
  return true;
}

function buildStateMessage(full = false) {
  if (full) touchTabs();
  const state = [...tabs.values()].map(tabState);
  const offer = passwordOffer && { origin: passwordOffer.origin, username: passwordOffer.username };
  const topSites = currentTopSites();
  const controls = pageControls.state();
  // 标量/轻量字段逐项比对，只下发发生变化的部分，避免每次发布都跨进程传输整包配置。
  const fields = {
    language: i18n.getLanguage(),
    languagePreference: i18n.getPreference(),
    systemLanguage: i18n.getSystemDefault(),
    languageMessage,
    theme: { mode: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors, message: themeMessage },
    font: { ...fontSettings, message: fontSettingsMessage },
    ui: { ...uiSettings, message: uiMessage },
    shortcuts: shortcutState(),
    performance: performanceSnapshot(),
    active, panel, offer,
    agent: { open: agentOpen, width: agentWidth, position: agentPosition },
    bookmarkMessage, bookmarkRevision, bookmarkIconSyncing, bookmarkLinkCheck,
    bookmarkBarVisible: showBookmarkBar(), bookmarkBarMode, toolsOpen, historyRevision, historyMessage,
    defaultBrowser: { ...defaultBrowserState, message: defaultBrowserMessage },
    passwords: panel === 'passwords' ? passwords?.list() ?? [] : [],
    passwordStatus: passwordStatusText(), passwordMessage, passwordReady: Boolean(passwords),
    translationStatus: translationStatusText(),
    about: aboutSnapshot(),
    adblock: adBlocker ? adBlocker.state() : emptyAdblockState,
    security: securitySnapshot(),
  };
  const message = {};
  for (const [key, value] of Object.entries(fields)) {
    if (fieldChanged(key, value, full)) message[key] = value;
  }
  const order = state.map(tab => tab.id).join(',');
  if (full) {
    message.tabs = state;
    message.pageControls = controls;
    lastPublishedTabs = new Map(state.map(tab => [tab.id, tab]));
    lastPublishedTabOrder = order;
    lastPublishedControls = controls;
  } else {
    if (order !== lastPublishedTabOrder) {
      lastPublishedTabOrder = order;
      lastPublishedTabs = new Map(state.map(tab => [tab.id, tab]));
      message.tabs = state;
    } else {
      const updates = [];
      for (const tab of state) {
        const previous = lastPublishedTabs.get(tab.id);
        if (previous && shallowEqual(previous, tab)) continue;
        lastPublishedTabs.set(tab.id, tab);
        updates.push(tab);
      }
      if (updates.length) message.tabUpdates = updates;
    }
    if (!shallowEqual(controls, lastPublishedControls)) {
      lastPublishedControls = controls;
      message.pageControls = controls;
    }
  }
  if (full || bookmarks !== lastPublishedBookmarks) {
    lastPublishedBookmarks = bookmarks;
    message.bookmarks = bookmarks;
    message.favicons = bookmarks.filter(item => item.url && item.favicon).map(item => ({ url: item.url, favicon: item.favicon }));
  }
  if (full || topSites !== lastPublishedTopSites) {
    lastPublishedTopSites = topSites;
    message.topSites = topSites;
  }
  return message;
}

function publishFull() {
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = undefined;
  }
  if (!window || window.isDestroyed()) return;
  syncPerformanceMonitor();
  send('browser:state', buildStateMessage(true));
  toolsMenu?.update();
  bookmarkMenu?.update();
  bookmarkQuick?.update();
  siteControls?.update();
  adblockPopup?.update();
  syncFindPopup();
}

function publish() {
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = undefined;
  }
  if (!window || window.isDestroyed()) return;
  syncPerformanceMonitor();
  const message = buildStateMessage(false);
  if (Object.keys(message).length) send('browser:state', message);
  toolsMenu?.update();
  bookmarkQuick?.update();
  siteControls?.update();
  adblockPopup?.update();
  syncFindPopup();
}

function recordVisit(tab, rawUrl) {
  const url = httpUrl(rawUrl);
  tab.visitId = null;
  if (tab.incognito || !url || !browsingHistory) return;
  try {
    tab.visitId = browsingHistory.visit(url, Date.now());
    historyMessage = '';
    historyRevision++;
    scheduleTopSitesRefresh();
  } catch {
    historyMessage = t('history.error.save');
  }
}

function updateVisitTitle(tab, title) {
  if (!tab.visitId || !title) return;
  try {
    if (browsingHistory.title(tab.visitId, title)) historyRevision++;
  } catch {
    historyMessage = t('history.error.update');
  }
}

function historySelection(value) {
  if (!Array.isArray(value) || !value.length) return null;
  if (!value.every(id => Number.isSafeInteger(id) && id > 0)) return null;
  return [...new Set(value)];
}

function manageHistory(event, action, value) {
  if (!trustShell(event) || panel !== 'history') return { error: t('history.error.panelClosed') };
  if (!browsingHistory) return { error: t('history.error.unavailable') };
  try {
    if (action === 'list') {
      const { query, offset, range, from, to } = value ?? {};
      if (typeof query !== 'string' || !Number.isSafeInteger(offset) || offset < 0) return { error: t('history.error.invalidSearch') };
      const filter = historyRangeFilter(range, from, to);
      if (filter.error) return { error: filter.error };
      return browsingHistory.list(query.trim().slice(0, 512), offset, filter);
    }
    if (action === 'clear') browsingHistory.clear();
    else if (action === 'remove-many') {
      const ids = historySelection(value);
      if (!ids) return { error: t('history.error.invalidSelection') };
      browsingHistory.removeMany(ids);
    } else if (action === 'open-many') {
      const ids = historySelection(value);
      if (!ids) return { error: t('history.error.invalidSelection') };
      const urls = ids.map(id => httpUrl(browsingHistory.url(id))).filter(Boolean);
      if (!urls.length) return { error: t('history.error.selectionRemoved') };
      for (const [index, url] of urls.entries()) createTab(url, index === urls.length - 1);
      return {};
    } else if (Number.isSafeInteger(value) && value > 0) {
      if (action === 'remove') browsingHistory.remove(value);
      if (action === 'open') {
        const url = httpUrl(browsingHistory.url(value));
        if (url) navigate(tabs.get(active), url);
        else return { error: t('history.error.removed') };
      }
    }
    if (action === 'clear' || action === 'remove' || action === 'remove-many') {
      historyMessage = '';
      historyRevision++;
      clearTopSitesCache();
      publish();
    }
    return {};
  } catch {
    return { error: t('history.error.actionFailed') };
  }
}

function showBookmarkBar() {
  if (bookmarkBarMode === 'never') return false;
  const tab = tabs.get(active);
  return bookmarkBarMode === 'always' || Boolean(!panel && tab && (tab.home || tab.view?.webContents.getURL() === 'about:blank'));
}

function setBookmarkBarMode(mode) {
  if (!['home', 'always', 'never'].includes(mode) || mode === bookmarkBarMode) return;
  const file = path.join(app.getPath('userData'), 'bookmark-bar-mode');
  try {
    fs.writeFileSync(file + '.tmp', mode, 'utf8');
    fs.renameSync(file + '.tmp', file);
    bookmarkBarMode = mode;
    bookmarkMessage = '';
  } catch {
    bookmarkMessage = t('bookmark.error.saveBarMode');
    togglePanel('bookmarks', true);
    return;
  }
  layout();
  publish();
}

function loadBookmarks() {
  bookmarkPath = path.join(app.getPath('userData'), 'bookmarks.json');
  try {
    const saved = JSON.parse(fs.readFileSync(bookmarkPath, 'utf8'));
    if (!Array.isArray(saved) || !saved.every(item => item && typeof item.title === 'string' &&
        (item.id ? typeof item.id === 'string' && !item.url :
          typeof item.url === 'string' && httpUrl(item.url) === item.url))) {
      throw new Error('invalid bookmark format');
    }
    for (const item of saved) {
      if (item.favicon && !bookmarkIcon(item.favicon, undefined, httpUrl)) delete item.favicon;
      if (item.iconUrl && httpUrl(item.iconUrl) !== item.iconUrl) delete item.iconUrl;
    }
    const folders = new Map(saved.filter(item => item.id).map(item => [item.id, item]));
    if (!saved.every(item => ancestors(folders, item.parentId))) throw new Error('invalid bookmark folder');
    bookmarks = saved;
  } catch (error) {
    if (error.code === 'ENOENT') return;
    bookmarkPath = null;
    bookmarkMessage = t('bookmark.error.readFailed');
  }
}

function withCachedIcons(items) {
  try {
    return syncBookmarkIcons(items, browsingHistory, nativeTheme.shouldUseDarkColors);
  } catch {
    historyMessage = t('history.error.iconRead');
    return items;
  }
}

function hydrateBookmarkIcons() {
  if (!window || window.isDestroyed()) return;
  const synced = withCachedIcons(bookmarks);
  if (synced !== bookmarks) saveBookmarks(synced, bookmarkMessage);
}

function saveBookmarks(next, message = '') {
  if (!bookmarkPath) return;
  const temporary = bookmarkPath + '.tmp';
  try {
    fs.mkdirSync(path.dirname(bookmarkPath), { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(temporary, bookmarkPath);
    bookmarks = next;
    bookmarkRevision++;
    bookmarkMessage = message;
  } catch {
    bookmarkMessage = t('bookmark.error.saveFailed');
  }
  publish();
}

async function checkBookmarkUrls() {
  if (bookmarkLinkCheck.checking) return;
  bookmarkLinkCheck = { checking: true, completed: 0, total: 0, results: [] };
  try {
    await checkBookmarkLinks({
      items: bookmarks, profile, httpUrl, timeoutMs: 8000, concurrency: 4,
      onProgress: (results, total) => {
        bookmarkLinkCheck = { checking: true, completed: results.length, total, results };
        publish();
      },
    });
  } catch {
    bookmarkMessage = t('bookmark.error.checkFailed');
  } finally {
    // 生成新快照，保证字段级 diff 能识别 checking 从 true 变为 false。
    bookmarkLinkCheck = { ...bookmarkLinkCheck, checking: false };
    publish();
  }
}

async function syncBookmarkFavicons() {
  if (bookmarkIconSyncing) return;
  if (!bookmarkPath) {
    bookmarkMessage = t('bookmark.error.storageUnavailable');
    publish();
    return;
  }
  bookmarkIconSyncing = true;
  const dark = nativeTheme.shouldUseDarkColors;
  try {
    const cached = withCachedIcons(bookmarks);
    const next = bookmarks.map((item, index) => item.favicon ? item : cached[index]);
    if (next.some((item, index) => item !== bookmarks[index])) saveBookmarks(next);
    await syncMissingBookmarkIcons({
      getBookmarks: () => bookmarks,
      saveBookmarks: (items, { total, updated, failed }) => saveBookmarks(items, total
        ? (failed
          ? t('bookmark.status.iconsUpdatedFailed', { updated, failed })
          : t('bookmark.status.iconsUpdated', { updated }))
        : t('bookmark.status.allIconsPresent')),
      loadIcon: url => iconLoader.loadPageIcon(url, dark),
      onProgress: (completed, total) => {
        bookmarkMessage = t('bookmark.status.syncingIcons', { completed, total });
        publish();
      },
      concurrency: 4,
    });
  } catch {
    bookmarkMessage = t('bookmark.error.syncFailed');
  } finally {
    bookmarkIconSyncing = false;
    publish();
  }
}

async function exchangeBookmarks(action) {
  const filters = [{ name: t('bookmark.dialog.filterName'), extensions: ['html', 'htm'] }];
  try {
    if (action === 'bookmark-import') {
      const result = await dialog.showOpenDialog(window, {
        title: t('bookmark.dialog.importTitle'), defaultPath: app.getPath('downloads'), filters, properties: ['openFile'],
      });
      if (result.canceled) return;
      if (!bookmarkPath) throw new Error('bookmark storage unavailable');
      const file = result.filePaths[0];
      if ((await fs.promises.stat(file)).size > 8 * 1024 * 1024) throw new Error('bookmark file too large');
      const incoming = await importBookmarks(await fs.promises.readFile(file, 'utf8'), httpUrl);
      const merged = mergeBookmarks(bookmarks, incoming);
      const additions = merged.slice(bookmarks.length);
      if (additions.length) {
        const folders = additions.filter(item => item.id).length;
        const pages = additions.length - folders;
        const summary = [
          pages ? t('bookmark.status.summaryBookmarks', { count: pages }) : '',
          folders ? t('bookmark.status.summaryFolders', { count: folders }) : '',
        ].filter(Boolean).join(t('common.listSeparator'));
        saveBookmarks(withCachedIcons(merged), t('bookmark.status.imported', { summary }));
        return;
      }
      bookmarkMessage = incoming.length ? t('bookmark.status.allExist') : t('bookmark.status.nothingToImport');
    } else {
      const result = await dialog.showSaveDialog(window, {
        title: t('bookmark.dialog.exportTitle'), defaultPath: path.join(app.getPath('downloads'), 'petrel-bookmarks.html'), filters,
      });
      if (result.canceled) return;
      await fs.promises.writeFile(result.filePath, exportBookmarks(bookmarks), 'utf8');
      bookmarkMessage = t('bookmark.status.exported');
    }
  } catch {
    bookmarkMessage = action === 'bookmark-import' ? t('bookmark.error.importFailed') : t('bookmark.error.exportFailed');
  }
  publish();
}

function toggleBookmark(tab, point) {
  const page = tab?.view?.webContents;
  const url = tab && !tab.panel ? httpUrl(tab.error || page?.getURL()) : null;
  if (!url) return;
  const existing = bookmarks.find(item => item.url === url);
  const anchor = Number.isFinite(point?.x) && Number.isFinite(point?.y) ? point : null;
  if (existing) {
    if (anchor) openBookmarkQuick(anchor, existing.id ?? existing.url);
    else saveBookmarks(bookmarks.filter(item => item.url !== url));
  } else {
    const favicon = tab.favicon;
    saveBookmarks([...bookmarks, { url, title: page?.getTitle() || url, ...(favicon && { favicon }) }]);
    if (anchor) openBookmarkQuick(anchor, url);
  }
}

function bookmarkQuickTarget() {
  if (bookmarkQuickKey === null) return null;
  return bookmarks.find(item => item.url && (item.id ?? item.url) === bookmarkQuickKey) ?? null;
}

function bookmarkQuickState() {
  const item = bookmarkQuickTarget();
  if (!item) return null;
  return {
    session: bookmarkQuickSession,
    key: bookmarkQuickKey,
    title: item.title,
    url: item.url ?? '',
    parentId: item.parentId ?? '',
    folders: bookmarkFolderList(bookmarks).map(folder => ({ id: folder.id, title: folder.title, path: folder.path })),
    existingUrls: bookmarks.filter(entry => entry.url && (entry.id ?? entry.url) !== bookmarkQuickKey).map(entry => entry.url),
    dark: nativeTheme.shouldUseDarkColors,
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
  };
}

function openBookmarkQuick(point, key) {
  if (!bookmarks.some(item => item.url && (item.id ?? item.url) === key)) return;
  bookmarkQuickSession++;
  bookmarkQuickKey = key;
  addressSuggestions.close('dismiss');
  bookmarkQuick?.open(point);
}

function saveBookmarkQuick(value) {
  const item = bookmarkQuickTarget();
  if (!item) return;
  const key = item.id ?? item.url;
  const title = typeof value?.title === 'string' ? value.title.trim().slice(0, 256) : '';
  if (!title) return;
  const url = typeof value?.url === 'string' ? value.url.trim() : (item.url ?? '');
  const parentId = typeof value?.parentId === 'string' && value.parentId ? value.parentId : undefined;
  try {
    let next = bookmarks;
    if ((item.parentId ?? undefined) !== parentId) {
      next = updateBookmarks(next, 'bookmark-move', { keys: [key], parentId }, httpUrl);
    }
    if (title !== item.title || url !== (item.url ?? '')) {
      next = updateBookmarks(next, 'bookmark-edit', { key, title, url }, httpUrl);
    }
    if (next !== bookmarks) saveBookmarks(next);
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function removeBookmarkQuick() {
  const item = bookmarkQuickTarget();
  if (item) deleteBookmark(item);
}

async function refreshPageIcon(tab, sources) {
  if (tab.incognito || !tab.view) return;
  const page = tab.view.webContents;
  const url = httpUrl(page.getURL());
  if (!url || tab.error) return;
  const { origin } = new URL(url);
  const dark = nativeTheme.shouldUseDarkColors;
  if (tab.iconCached) {
    if (!tab.iconTimer) {
      tab.iconTimer = setTimeout(() => {
        tab.iconTimer = undefined;
        tab.iconCached = false;
        void refreshPageIcon(tab, tab.iconSources?.sources ?? []);
      }, 3000);
      tab.iconTimer.unref?.();
    }
    return;
  }
  const favicon = await iconLoader.loadIcons(tab, origin, sources, dark);
  if (dark !== nativeTheme.shouldUseDarkColors) return;
  if (!favicon || page.isDestroyed() || tab.error || URL.parse(page.getURL())?.origin !== origin) return;
  if (tab.favicon === favicon) return;
  if (tab.visitId) {
    try {
      browsingHistory.saveIcon(origin, favicon, tab.visitId, dark);
      scheduleTopSitesRefresh();
    } catch {
      historyMessage = t('history.error.iconCache');
    }
  }
  tab.favicon = favicon;
  touchTab(tab);
  let changed = false;
  const next = bookmarks.map(item => {
    if (!item.url || item.favicon === favicon || !bookmarkIconOrigins(item.url, item.iconUrl).includes(origin)) return item;
    changed = true;
    return { ...item, favicon };
  });
  if (changed) {
    saveBookmarks(next, bookmarkMessage);
  } else {
    publish();
  }
}

function bookmarkMenuTarget() {
  if (bookmarkMenuTargetKey === null) return null;
  return bookmarks.find(entry => (entry.id ?? entry.url) === bookmarkMenuTargetKey) ?? null;
}

function bookmarkMenuState() {
  const item = bookmarkMenuTarget();
  const page = tabs.get(active)?.view?.webContents;
  return {
    bookmarkBarMode,
    hasItem: Boolean(item),
    hasUrl: Boolean(item?.url),
    canAddCurrent: Boolean(httpUrl(page?.getURL())),
    dark: nativeTheme.shouldUseDarkColors,
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
    shortcuts: shortcutAccelerators(),
  };
}

function runBookmarkMenuAction(action, value) {
  const item = bookmarkMenuTarget();
  switch (action) {
    case 'open-new': if (item?.url) createTab(item.url, false); break;
    case 'open-current': if (item?.url) navigate(tabs.get(active), item.url); break;
    case 'copy-url': if (item?.url) writeClipboardText(item.url); break;
    case 'rename': {
      if (!item) break;
      bookmarkRenaming = true;
      window.webContents.focus();
      send('browser:bookmark-command', { action: 'rename', key: item.id ?? item.url });
      break;
    }
    case 'edit': if (item?.url) openBookmarkQuick(bookmarkMenuAnchor, item.id ?? item.url); break;
    case 'delete': if (item) deleteBookmark(item); break;
    case 'add-current': {
      const tab = tabs.get(active);
      const page = tab?.view?.webContents;
      const url = httpUrl(page?.getURL());
      if (!url) break;
      const existing = bookmarks.find(entry => entry.url === url);
      if (existing) openBookmarkQuick(bookmarkMenuAnchor, existing.id ?? existing.url);
      else saveBookmarks([...bookmarks, { url, title: page.getTitle() || url, favicon: tab.favicon, parentId: item?.id ?? item?.parentId }]);
      break;
    }
    case 'new-folder': bookmarkCommand('folder', item); break;
    case 'manager': togglePanel('bookmarks', true); break;
    case 'bookmark-bar-mode': if (typeof value === 'string') setBookmarkBarMode(value); break;
  }
}

function buildBookmarkFolderMenu(id, icons, start) {
  const children = new Map();
  for (const item of bookmarks) {
    if (!children.has(item.parentId)) children.set(item.parentId, []);
    children.get(item.parentId).push(item);
  }
  function items(parent) {
    const entries = children.get(parent) ?? [];
    if (!entries.length) return [{ label: t('bookmark.menu.emptyFolder'), enabled: false }];
    return entries.map(item => {
      const label = item.title.replaceAll('&', '&&');
      if (item.id) return menuItem('folder', { label, submenu: items(item.id) });
      const entry = menuItem('bookmark', { label, toolTip: item.title + '\n' + item.url, click: () => navigate(tabs.get(active), item.url) });
      const source = icons[item.url];
      if (!source) return entry;
      const image = nativeImage.createFromDataURL(source);
      if (image.isEmpty()) return entry;
      entry.icon = image.resize({ width: 16, height: 16 });
      entry.icon.addRepresentation({ scaleFactor: 2, dataURL: source });
      return entry;
    });
  }
  if (!id) children.set(undefined, (children.get(undefined) ?? []).slice(start));
  return Menu.buildFromTemplate(items(id));
}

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

function chromeTop() {
  return verticalTabBar() ? toolbarHeight : chromeHeight;
}

function layout() {
  if (!window || window.isDestroyed()) return;
  const [width, height] = window.getContentSize();
  // 网页全屏（HTML Fullscreen）时页面视图铺满整个窗口，不保留浏览器界面与燕灵侧栏占位。
  const htmlFullscreen = Boolean(htmlFullscreenTab && htmlFullscreenTab.id === active);
  const fullscreen = htmlFullscreen || window.isFullScreen();
  const top = fullscreen ? 0 : chromeTop() + (passwordOffer ? 48 : 0) + (showBookmarkBar() ? bookmarkBarHeight : 1);
  // 垂直标签栏位于左侧边栏；全屏时与浏览器顶部栏一起隐藏。
  const rail = fullscreen ? 0 : verticalTabBar() ? uiSettings.tabBarWidth : 0;
  // 燕灵侧栏可停靠左右两侧，网页视图让出侧栏宽度以保持并排可见。
  const sidebar = htmlFullscreen ? 0 : agentSidebarWidth(width);
  const pageWidth = Math.max(0, width - rail - sidebar);
  const pageX = rail + (htmlFullscreen || agentPosition !== 'left' ? 0 : sidebar);
  for (const tab of tabs.values()) {
    const { id, view, home, error } = tab;
    if (!view) continue;
    const visible = id === active && !panel && !home && !error && (tab.hasContent || !tab.pendingUrl);
    // 只有可见性或尺寸真正变化时才调用原生接口，避免每次导航/停载都刷一遍全部标签。
    const boundsKey = visible ? `${pageX}:${top}:${pageWidth}:${Math.max(0, height - top)}` : '';
    if (tab.layoutKey === boundsKey) continue;
    tab.layoutKey = boundsKey;
    view.setVisible(visible);
    if (visible) view.setBounds({ x: pageX, y: top, width: pageWidth, height: Math.max(0, height - top) });
  }
  findPopup?.reposition();
}

function exitHtmlFullscreen() {
  const tab = htmlFullscreenTab;
  if (!tab) return;
  htmlFullscreenTab = null;
  const page = tab.view?.webContents;
  if (page && !page.isDestroyed()) void page.executeJavaScript('document.exitFullscreen().catch(() => {})').catch(() => {});
  layout();
}

function select(id) {
  if (!tabs.has(id)) return;
  if (htmlFullscreenTab && htmlFullscreenTab.id !== id) exitHtmlFullscreen();
  addressSuggestions.close('dismiss');
  if (active !== id) clearOffer();
  const previous = tabs.get(active);
  if (previous && previous.id !== id) previous.lastActiveAt = Date.now();
  active = id;
  const tab = tabs.get(id);
  // 休眠标签页在切换回来时重新创建视图并加载原地址。
  if (tab.sleeping) wakeTab(tab);
  tab.lastActiveAt = Date.now();
  panel = tab.panel ?? null;
  layout();
  if (!panel && !tab.home && !tab.error && tab.view) tab.view.webContents.focus();
  else window.webContents.focus();
  publish();
  agentEvents.publish(AGENT_EVENTS.TAB_ACTIVATE, {
    tabId: id, previousId: previous?.id ?? null, url: tabAddress(tab), incognito: tab.incognito,
  });
}

function navigate(tab, url) {
  if (!tab || !url) return;
  if (htmlFullscreenTab === tab) exitHtmlFullscreen();
  addressSuggestions.close('dismiss');
  touchTab(tab);
  tab.httpsOriginal = '';
  if (/^petrel:/i.test(url)) {
    const name = internalPage(url);
    if (name) {
      if (tab.panel && tab.panel !== name) {
        tab.panelHistory.push(tab.panel);
        tab.panelForward = [];
      } else if (!tab.panel) {
        tab.panelHistory = [];
        tab.panelForward = [];
      }
      tab.panel = name;
      if (tab.id === active) {
        panel = name;
        window.webContents.focus();
      }
      layout();
      publish();
      return;
    }
    tab.panel = null;
    tab.panelHistory = [];
    tab.panelForward = [];
    tab.home = false;
    tab.error = url;
    if (tab.id === active) panel = null;
    layout();
    publish();
    return;
  }
  const wasPanel = Boolean(tab.panel);
  const wasError = Boolean(tab.error);
  tab.panel = null;
  if (wasPanel) {
    tab.panelHistory = [];
    tab.panelForward = [];
  }
  // 启用 HTTPS 优先时先尝试安全连接，并记录原始 HTTP 地址用于加载失败时回退。
  const upgraded = security?.upgradeUrl(url) ?? '';
  const target = upgraded || url;
  tab.httpsOriginal = upgraded ? url : '';
  tab.error = '';
  tab.pendingUrl = target;
  if (tab.id === active) panel = null;
  if (wasPanel || wasError || !tab.view) ensureView(tab);
  layout();
  tab.view.webContents.focus();
  const loaded = tab.view.webContents.loadURL(target);
  loaded.catch(() => {});
  publish();
  return loaded;
}

// 安全连接的 HTTPS 升级在加载失败时回退到原始 HTTP 地址，并记住该主机避免反复重试。
function fallbackHttpsLoad(tab, failedUrl) {
  if (!tab.httpsOriginal || !security) return false;
  const original = tab.httpsOriginal;
  let from;
  let to;
  try {
    from = new URL(original);
    to = new URL(failedUrl);
  } catch {
    return false;
  }
  if (to.protocol !== 'https:' || to.hostname !== from.hostname) return false;
  tab.httpsOriginal = '';
  security.noteHttpsFailure(failedUrl);
  tab.pendingUrl = original;
  tab.view.webContents.loadURL(original).catch(() => {});
  return true;
}

function disposeTab(tab) {
  if (htmlFullscreenTab === tab) htmlFullscreenTab = null;
  if (tab.iconTimer) {
    clearTimeout(tab.iconTimer);
    tab.iconTimer = undefined;
  }
  if (tab.view) tab.view.webContents.close();
  if (tab.incognito) privateSessions.release().catch(() => console.error('Failed to clean up incognito session'));
}

function close(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  if (htmlFullscreenTab === tab) exitHtmlFullscreen();
  const ids = [...tabs.keys()];
  if (!tab.incognito) closedTabs.push({
    closedAt: Date.now(), url: tabAddress(tab), index: ids.indexOf(id),
    muted: tab.view ? tab.view.webContents.isAudioMuted() : false,
  });
  if (closedTabs.length > 25) closedTabs.shift();
  tabs.delete(id);
  const closedUrl = tabAddress(tab);
  if (tab.view) window.contentView.removeChildView(tab.view);
  disposeTab(tab);
  agentEvents.publish(AGENT_EVENTS.TAB_CLOSE, { tabId: id, url: closedUrl, incognito: tab.incognito });
  if (!tabs.size) createTab();
  else if (active === id) select(ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1]);
  else publish();
}

function restoreTab() {
  const saved = closedTabs.pop();
  if (!saved) return;
  const tab = createTab(saved.url, true, false);
  if (tab.view) {
    tab.view.webContents.setAudioMuted(saved.muted);
    touchTab(tab);
  }
  const ordered = [...tabs.values()].filter(item => item !== tab);
  ordered.splice(Math.min(saved.index, ordered.length), 0, tab);
  tabs.clear();
  for (const item of ordered) tabs.set(item.id, item);
  publish();
}

function reloadTab(tab, bypassCache) {
  if (!tab || tab.home || tab.panel) return;
  if (tab.error) navigate(tab, httpUrl(tab.error));
  else if (!tab.view) return;
  else if (bypassCache) tab.view.webContents.reloadIgnoringCache();
  else tab.view.webContents.reload();
}

function findPopupState() {
  const tab = tabs.get(active);
  if (htmlFullscreenTab || panel || !tab?.findOpen || !tab.view || tab.home || tab.error) return null;
  return {
    query: tab.findQuery,
    activeMatchOrdinal: tab.findResult.activeMatchOrdinal,
    matches: tab.findResult.matches,
    dark: nativeTheme.shouldUseDarkColors,
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
  };
}

// 弹窗悬浮在页面右上角：位于工具栏（含密码提示条与书签栏）下方，全屏时贴近顶部。
function findPopupTop() {
  if (window.isFullScreen()) return 8;
  return chromeTop() + (passwordOffer ? 48 : 0) + (showBookmarkBar() ? bookmarkBarHeight : 1) + 6;
}

function syncFindPopup() {
  if (!findPopup) return;
  if (findPopupState()) findPopup.show();
  else findPopup.hide();
}

function openFind() {
  const tab = tabs.get(active);
  if (!tab || tab.home || tab.error || panel || !tab.view) return;
  tab.findOpen = true;
  layout();
  publish();
  findPopup?.focus();
}

function findInTab(query, forward, next) {
  const tab = tabs.get(active);
  if (!tab?.findOpen || panel || !tab.view || typeof query !== 'string' || query.length > 512) return;
  if (query !== tab.findQuery) tab.view.webContents.stopFindInPage('clearSelection');
  tab.findQuery = query;
  if (!query) {
    tab.view.webContents.stopFindInPage('clearSelection');
    tab.findResult = { activeMatchOrdinal: 0, matches: 0 };
    publish();
    return;
  }
  tab.view.webContents.findInPage(query, { forward, findNext: !next });
}

function closeFind() {
  const tab = tabs.get(active);
  if (!tab?.findOpen) {
    findPopup?.hide();
    return;
  }
  tab.findOpen = false;
  tab.view?.webContents.stopFindInPage('clearSelection');
  layout();
  publish();
  tab.view?.webContents.focus();
}

function privateTabItem() {
  return menuItem('ghost', {
    id: 'tab-private', label: t('tabs.incognito'), accelerator: shortcutAccelerator('new-private-tab'),
    click: () => createTab(undefined, true, true),
  });
}

function buildTabMenu(id) {
  const tab = tabs.get(id);
  const entries = [
    menuItem('panel-top', { id: 'tab-new', label: t('tabs.newTab'), accelerator: shortcutAccelerator('new-tab'), click: () => createTab() }),
    privateTabItem(),
    menuItem('undo-2', { id: 'tab-restore', label: t('tabs.restore'), accelerator: shortcutAccelerator('restore-tab'), enabled: closedTabs.length > 0, click: restoreTab }),
    { type: 'separator' },
    menuItem('panel-top', {
      id: 'tab-bar-top', label: t('settings.tabBar.top'), type: 'radio', checked: !verticalTabBar(),
      click: () => setTabBarPosition('top'),
    }),
    menuItem('panel-top', {
      id: 'tab-bar-left', label: t('settings.tabBar.left'), type: 'radio', checked: verticalTabBar(),
      click: () => setTabBarPosition('left'),
    }),
  ];
  if (!tab) return Menu.buildFromTemplate(entries);
  const ids = [...tabs.keys()];
  const left = ids.slice(0, ids.indexOf(id));
  const right = ids.slice(ids.indexOf(id) + 1);
  const page = tab.view?.webContents;
  const muted = page ? page.isAudioMuted() : false;
  const sleepEntry = tab.sleeping
    ? menuItem('play', {
      id: 'tab-wake', label: t('tabs.wake'),
      click: () => {
        if (!tabs.has(id) || !tab.sleeping) return;
        wakeTab(tab);
        publish();
      },
    })
    : menuItem('pause', {
      id: 'tab-sleep', label: t('tabs.sleep'), enabled: canSleepTab(tabSleepInfo(tab), active),
      click: () => {
        if (!tabs.has(id) || !sleepTab(tab)) return;
        publish();
      },
    });
  return Menu.buildFromTemplate([
    ...entries, { type: 'separator' },
    menuItem('rotate-cw', { id: 'tab-reload', label: t('tabs.reload'), accelerator: shortcutAccelerator('reload'), enabled: !tab.home && !tab.panel, click: () => reloadTab(tab, false) }),
    menuItem('copy', { id: 'tab-duplicate', label: t('tabs.duplicate'), click: () => createTab(tabAddress(tab), true, tab.incognito) }),
    menuItem(muted ? 'volume-2' : 'volume-x', {
      id: 'tab-mute', label: muted ? t('tabs.unmute') : t('tabs.mute'), enabled: !tab.sleeping,
      click: () => {
        if (!tabs.has(id) || !tab.view) return;
        tab.view.webContents.setAudioMuted(!tab.view.webContents.isAudioMuted());
        touchTab(tab);
        publish();
      },
    }),
    sleepEntry,
    { type: 'separator' },
    menuItem('x', { id: 'tab-close', label: t('tabs.close'), accelerator: shortcutAccelerator('close-tab'), click: () => close(id) }),
    menuItem('copy-x', { id: 'tab-close-others', label: t('tabs.closeOthers'), enabled: ids.length > 1, click: () => {
      select(id);
      for (const other of ids.filter(value => value !== id)) close(other);
    } }),
    menuItem('panel-left-close', { id: 'tab-close-left', label: t('tabs.closeLeft'), enabled: left.length > 0, click: () => {
      for (const other of left) close(other);
    } }),
    menuItem('panel-right-close', { id: 'tab-close-right', label: t('tabs.closeRight'), enabled: right.length > 0, click: () => {
      for (const other of right) close(other);
    } }),
  ]);
}

function bookmarkCommand(action, item) {
  togglePanel('bookmarks', true);
  send('browser:bookmark-command', { action, key: item?.id ?? item?.url, parentId: item?.id ?? item?.parentId });
}

function tabMenuState() {
  const id = tabMenuTargetId;
  const tab = id === null ? null : tabs.get(id);
  const ids = [...tabs.keys()];
  const left = tab ? ids.slice(0, ids.indexOf(id)) : [];
  const right = tab ? ids.slice(ids.indexOf(id) + 1) : [];
  const page = tab?.view?.webContents;
  const muted = page ? page.isAudioMuted() : false;
  const sleeping = Boolean(tab?.sleeping);
  return {
    tabBarPosition: uiSettings.tabBarPosition,
    hasTab: Boolean(tab),
    canRestore: closedTabs.length > 0,
    canReload: Boolean(tab && !tab.home && !tab.panel),
    muted,
    sleeping,
    canMute: Boolean(tab && !sleeping),
    canSleep: Boolean(tab && (sleeping || canSleepTab(tabSleepInfo(tab), active))),
    canCloseOthers: Boolean(tab && ids.length > 1),
    canCloseLeft: Boolean(tab && left.length > 0),
    canCloseRight: Boolean(tab && right.length > 0),
    dark: nativeTheme.shouldUseDarkColors,
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
    shortcuts: shortcutAccelerators(),
  };
}

function showTabContextMenu(value) {
  const { id, x, y } = value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (id !== undefined && id !== null && !tabs.has(id)) return;
  tabMenuTargetId = id === undefined || id === null ? null : id;
  tabMenu?.open({ x, y });
}

function runTabMenuAction(action, value) {
  const id = tabMenuTargetId;
  const tab = id === null ? null : tabs.get(id);
  switch (action) {
    case 'new': createTab(); break;
    case 'private': createTab(undefined, true, true); break;
    case 'restore': restoreTab(); break;
    case 'reload': if (tab) reloadTab(tab, false); break;
    case 'duplicate': if (tab) createTab(tabAddress(tab), true, tab.incognito); break;
    case 'mute': {
      if (!tab || !tabs.has(id) || !tab.view) break;
      tab.view.webContents.setAudioMuted(!tab.view.webContents.isAudioMuted());
      touchTab(tab);
      publish();
      break;
    }
    case 'sleep': {
      if (!tab || !tabs.has(id)) break;
      const changed = tab.sleeping ? (wakeTab(tab), true) : sleepTab(tab);
      if (changed) publish();
      break;
    }
    case 'close': if (tab) close(id); break;
    case 'close-others': {
      if (!tab) break;
      const ids = [...tabs.keys()];
      select(id);
      for (const other of ids.filter(entry => entry !== id)) close(other);
      break;
    }
    case 'close-left': {
      if (!tab) break;
      const ids = [...tabs.keys()];
      for (const other of ids.slice(0, ids.indexOf(id))) close(other);
      break;
    }
    case 'close-right': {
      if (!tab) break;
      const ids = [...tabs.keys()];
      for (const other of ids.slice(ids.indexOf(id) + 1)) close(other);
      break;
    }
    case 'tab-bar-position': if (typeof value === 'string') setTabBarPosition(value); break;
  }
}

function buildBookmarkMenu(key, onRename, onDelete, onEdit) {
  const item = bookmarks.find(entry => (entry.id ?? entry.url) === key);
  const entries = [];
  if (item?.url) entries.push(menuItem('external-link', {
    id: 'bookmark-open-new', label: t('bookmark.menu.openNew'),
    click: () => createTab(item.url, false),
  }));
  if (item?.url) entries.push(
    menuItem('panel-top', { id: 'bookmark-open-current', label: t('bookmark.menu.openCurrent'), click: () => navigate(tabs.get(active), item.url) }),
    menuItem('link', { id: 'bookmark-copy', label: t('bookmark.menu.copyUrl'), click: () => writeClipboardText(item.url) }),
  );
  if (item && entries.length) entries.push({ type: 'separator' });
  if (item) entries.push(
    menuItem('pencil', { id: 'bookmark-rename', label: t('bookmark.menu.rename'), click: () => onRename?.(item) }),
    ...(item.url ? [menuItem('file-pen-line', { id: 'bookmark-edit', label: t('bookmark.menu.edit'), click: () => (onEdit ? onEdit(item) : bookmarkCommand('edit', item)) })] : []),
    menuItem('trash-2', { id: 'bookmark-delete', label: t('bookmark.menu.delete'), click: () => { deleteBookmark(item); onDelete?.(item); } }),
  );
  if (entries.length) entries.push({ type: 'separator' });
  entries.push(
    menuItem('bookmark-plus', { id: 'bookmark-add-current', label: t('bookmark.menu.addCurrent'), enabled: Boolean(httpUrl(tabs.get(active)?.view?.webContents.getURL())), click: () => {
      const tab = tabs.get(active);
      const page = tab?.view?.webContents;
      const url = httpUrl(page?.getURL());
      if (!url) return;
      const existing = bookmarks.find(entry => entry.url === url);
      if (existing) bookmarkCommand('edit', existing);
      else saveBookmarks([...bookmarks, { url, title: page.getTitle() || url, favicon: tab.favicon, parentId: item?.id ?? item?.parentId }]);
    } }),
    menuItem('folder-plus', { id: 'bookmark-folder-new', label: t('bookmark.menu.newFolder'), click: () => bookmarkCommand('folder', item) }),
    { type: 'separator' },
    menuItem('library', { id: 'bookmark-manager', label: t('bookmark.menu.manager'), accelerator: shortcutAccelerator('bookmarks'), click: () => togglePanel('bookmarks', true) }),
    {
      id: 'bookmark-bar-toggle', label: t('bookmark.menu.alwaysShowBar'), type: 'checkbox', checked: bookmarkBarMode === 'always',
      accelerator: shortcutAccelerator('bookmark-bar'), registerAccelerator: false,
      click: item => setBookmarkBarMode(item.checked ? 'always' : 'home'),
    },
  );
  return Menu.buildFromTemplate(entries);
}

function popupMenu(menu, value, callback) {
  const { x, y } = value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const [width, height] = window.getContentSize();
  menu.popup({ window, callback, x: Math.round(Math.max(0, Math.min(x, width))), y: Math.round(Math.max(0, Math.min(y, height))) });
}

function deleteBookmark(item) {
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-delete-many', { keys: [item.id ?? item.url] }, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function renameBookmark(value) {
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-rename', value, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
  return bookmarks.find(item => (item.id ?? item.url) === value?.key)?.title;
}

function showBookmarkContextMenu(value) {
  const { key, x, y } = value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (key !== undefined && key !== null && typeof key !== 'string') return;
  if (typeof key === 'string' && !bookmarks.some(entry => (entry.id ?? entry.url) === key)) return;
  bookmarkMenuTargetKey = typeof key === 'string' ? key : null;
  bookmarkMenuAnchor = { x, y };
  bookmarkMenu?.open({ x, y });
}

function reorderBookmark(value) {
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-reorder', value, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function moveBookmarkToRoot(key) {
  const last = bookmarks.filter(item => !item.parentId && (item.id ?? item.url) !== key).at(-1);
  if (last) {
    reorderBookmark({ key, targetKey: last.id ?? last.url, position: 'after' });
    return;
  }
  try {
    saveBookmarks(updateBookmarks(bookmarks, 'bookmark-move', { keys: [key], parentId: undefined }, httpUrl));
  } catch (error) {
    bookmarkMessage = error.message;
    publish();
  }
}

function showBookmarkPopup(value) {
  const { id, start, x, y } = value ?? {};
  if (!Array.isArray(value?.folders)) return;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (id ? !bookmarks.some(item => item.id === id) : !Number.isInteger(start) || start < 0) return;
  if (bookmarkPopup && !bookmarkPopup.isDestroyed()) bookmarkPopup.close();
  const bar = value.bar && ['left', 'top', 'right', 'bottom'].every(key => Number.isFinite(value.bar[key])) ? value.bar : null;
  const barItems = Array.isArray(value.barItems)
    ? value.barItems.filter(item => typeof item?.key === 'string' && Number.isFinite(item.left) && Number.isFinite(item.right)
      && bookmarks.some(entry => (entry.id ?? entry.url) === item.key && !entry.parentId))
    : [];
  const dragKey = typeof value.dragKey === 'string'
    && bookmarks.some(entry => (entry.id ?? entry.url) === value.dragKey) ? value.dragKey : '';
  bookmarkPopupDrag = Boolean(dragKey);
  bookmarkPopup = openBookmarkPopup({
    owner: window, items: bookmarkItems(bookmarks, id, id ? 0 : start), x, y,
    folders: value.folders.filter(folder => bookmarks.some(item => item.id === folder.id && !item.parentId)),
    bar, barItems, dragKey, folderId: id || '',
    rendererUrl: popupRendererUrl('bookmark-popup.html'),
    getFolderItems: key => bookmarkItems(bookmarks, key, 0),
    onOpen: (url, newTab) => {
      if (!bookmarks.some(item => item.url === url)) return;
      if (newTab) createTab(url, false);
      else navigate(tabs.get(active), url);
    },
    onContext: (key, position, host, dismiss) => {
      let renameKey;
      let deleted = false;
      const [width, height] = host.getContentSize();
      buildBookmarkMenu(key, item => { renameKey = item.id ?? item.url; }, () => { deleted = true; }, item => {
        if (item?.url) openBookmarkQuick(position, item.id ?? item.url);
      }).popup({
        window: host, callback: () => dismiss(renameKey, deleted),
        x: Math.round(Math.max(0, Math.min(position.x, width))),
        y: Math.round(Math.max(0, Math.min(position.y, height))),
      });
    },
    onDrop: value => {
      if (value.position === 'root') moveBookmarkToRoot(value.key);
      else reorderBookmark(value);
    },
    onRename: renameBookmark,
    isRootTarget: key => bookmarks.some(item => (item.id ?? item.url) === key && !item.parentId),
  });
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
  if (!window || window.isDestroyed()) return;
  const dark = nativeTheme.shouldUseDarkColors;
  if (iconDark !== dark) {
    iconDark = dark;
    const synced = withCachedIcons(bookmarks);
    if (synced !== bookmarks) saveBookmarks(synced, bookmarkMessage);
  }
  window.setBackgroundColor(dark ? '#1d2320' : '#f5f4ee');
  for (const { view } of tabs.values()) view?.setBackgroundColor(dark ? '#1d2320' : '#f5f4ee');
  if (!isMac) window.setTitleBarOverlay(titleBarOverlay());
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
  for (const { view } of tabs.values()) {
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
    if (!isMac && window && !window.isDestroyed()) window.setTitleBarOverlay(titleBarOverlay());
    layout();
  }
  publish();
}

function countSleepingTabs() {
  let count = 0;
  for (const tab of tabs.values()) if (tab.sleeping) count++;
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
    sleepingSavedMB: sleepingMemoryMB(tabs.values()),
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

function stopPerformanceMonitor() {
  if (!performanceMetricsTimer) return;
  clearInterval(performanceMetricsTimer);
  performanceMetricsTimer = 0;
}

// 仅在设置面板打开期间采样并推送资源占用，避免空闲时持续消耗 CPU。
function syncPerformanceMonitor() {
  if (panel !== 'settings') {
    stopPerformanceMonitor();
    return;
  }
  if (performanceMetricsTimer) return;
  samplePerformanceMetrics();
  performanceMetricsTimer = setInterval(() => {
    if (panel !== 'settings') {
      stopPerformanceMonitor();
      return;
    }
    samplePerformanceMetrics();
    publish();
  }, 2000);
  performanceMetricsTimer.unref?.();
}

async function refreshPerformanceCache() {
  if (!profile) return;
  try {
    performanceCacheSize = await profile.getCacheSize();
    publish();
  } catch {
    performanceCacheMessage = 'performance.error.cacheSize';
    publish();
  }
}

async function clearPerformanceCache() {
  if (!profile || performanceCacheClearing) return;
  performanceCacheClearing = true;
  performanceCacheMessage = '';
  publish();
  try {
    await profile.clearCache();
    performanceCacheSize = await profile.getCacheSize();
    performanceCacheMessage = 'performance.cache.cleared';
  } catch {
    performanceCacheMessage = 'performance.error.cacheClear';
  } finally {
    performanceCacheClearing = false;
    publish();
  }
}

// 收集判断标签页能否休眠所需的当前状态，供 tab-sleep 纯函数使用。
function tabSleepInfo(tab) {
  const page = tab.view?.webContents;
  const alive = Boolean(page && !page.isDestroyed());
  return {
    id: tab.id,
    sleeping: Boolean(tab.sleeping),
    home: Boolean(tab.home),
    panel: Boolean(tab.panel),
    error: Boolean(tab.error),
    pendingUrl: Boolean(tab.pendingUrl),
    hasView: alive,
    audible: alive && page.isCurrentlyAudible(),
    loading: alive && page.isLoading(),
    devtools: alive && page.isDevToolsOpened(),
    lastActiveAt: tab.lastActiveAt ?? 0,
  };
}

// 休眠前读取该标签页渲染进程的工作集大小，用于估算休眠释放的内存。
function pageMemoryMB(page) {
  try {
    return rendererMemoryMB(app.getAppMetrics(), page.getOSProcessId());
  } catch {
    return 0;
  }
}

// 回收后台标签页的 WebContents 以释放渲染进程内存；仅释放可安全恢复的网页。
function sleepTab(tab, now = Date.now()) {
  if (!tab || !canSleepTab(tabSleepInfo(tab), active)) return false;
  const page = tab.view.webContents;
  const previous = computeTabState(tab);
  const target = resolveSleepUrl(previous.url, page.getURL(), httpUrl);
  if (!target) return false;
  tab.sleepMemoryMB = pageMemoryMB(page);
  tab.sleeping = true;
  tab.sleepTitle = previous.title;
  tab.sleepUrl = target;
  tab.lastActiveAt = now;
  tab.layoutKey = '';
  if (tab.iconTimer) {
    clearTimeout(tab.iconTimer);
    tab.iconTimer = undefined;
  }
  tab.iconRequest = undefined;
  const view = tab.view;
  tab.view = null;
  window.contentView.removeChildView(view);
  page.close();
  touchTab(tab);
  agentEvents.publish(AGENT_EVENTS.TAB_SLEEP, { tabId: tab.id, url: tab.sleepUrl, title: tab.sleepTitle, incognito: tab.incognito });
  return true;
}

function wakeTab(tab) {
  if (!tab?.sleeping) return;
  tab.sleeping = false;
  tab.sleepMemoryMB = 0;
  const url = wakeUrl(tab.sleepUrl, httpUrl);
  tab.sleepUrl = '';
  tab.sleepTitle = '';
  tab.lastActiveAt = Date.now();
  const upgraded = url ? security?.upgradeUrl(url) ?? '' : '';
  const target = upgraded || url;
  tab.httpsOriginal = upgraded ? url : '';
  tab.pendingUrl = target || '';
  ensureView(tab);
  touchTab(tab);
  if (target) tab.view.webContents.loadURL(target).catch(() => {});
  agentEvents.publish(AGENT_EVENTS.TAB_WAKE, { tabId: tab.id, url: target || '', incognito: tab.incognito });
}

function sleepIdleTabs() {
  if (!performanceSettings.tabSleep) return;
  const timeout = performanceSettings.tabSleepMinutes * 60000;
  const now = Date.now();
  const infos = [...tabs.values()].map(tabSleepInfo);
  const ids = idleSleepTabIds(infos, { activeId: active, now, timeout });
  let changed = false;
  for (const id of ids) {
    const tab = tabs.get(id);
    if (tab && sleepTab(tab, now)) changed = true;
  }
  if (changed) publish();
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
    if (isMac) Menu.setApplicationMenu(buildApplicationMenu());
    fullscreenExit?.destroy?.();
    for (const { view } of tabs.values()) view?.webContents.send('i18n:changed');
  }
  publishFull();
}

let defaultBrowserCheck = 0;
let defaultBrowserCheckedAt = 0;
let defaultBrowserPoll = 0;
const defaultBrowserRefreshInterval = 30000;
const defaultBrowserPollInterval = 2000;
const defaultBrowserPollDuration = 180000;
function stopDefaultBrowserPoll() {
  if (!defaultBrowserPoll) return;
  clearInterval(defaultBrowserPoll);
  defaultBrowserPoll = 0;
}
function startDefaultBrowserPoll() {
  stopDefaultBrowserPoll();
  const started = Date.now();
  defaultBrowserPoll = setInterval(async () => {
    if (panel !== 'settings' || Date.now() - started > defaultBrowserPollDuration) {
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
  if (!defaultBrowserService || panel !== 'settings') return;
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

function currentSite() {
  const tab = tabs.get(active);
  if (!tab || tab.home || tab.error || panel || tab.pendingUrl || !tab.view) return null;
  return URL.parse(httpUrl(tab.view.webContents.getURL()))?.origin ?? null;
}

function openDataDialog(origin) {
  if (dataWindow || clearingData) return;
  addressSuggestions.close('dismiss');
  dataTarget = origin ? { id: active, origin } : null;
  const english = i18n.getLanguage() === 'en-US';
  const child = new BrowserWindow({
    parent: window, modal: true, show: false, width: 516, height: origin ? (english ? 606 : 554) : (english ? 622 : 574), useContentSize: true,
    icon: windowIcon,
    resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true,
    title: origin ? t('data.title.site') : t('data.title.all'),
    webPreferences: { sandbox: true, preload: path.join(__dirname, '../preload/shell.js') },
  });
  dataWindow = child;
  hardenWindow(child);
  child.on('close', event => { if (clearingData) event.preventDefault(); });
  child.once('closed', () => {
    dataWindow = null;
    dataTarget = null;
  });
  child.once('ready-to-show', () => child.show());
  const url = new URL(window.webContents.getURL());
  url.searchParams.set('dataDialog', origin ?? '');
  url.searchParams.set('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  url.searchParams.set('language', i18n.getLanguage());
  url.searchParams.set('uiFont', uiSettings.font);
  url.searchParams.set('uiSize', uiSettings.size);
  child.loadURL(url.href).catch(() => { if (!child.isDestroyed()) child.destroy(); });
}

function trustDataDialog(event) {
  return dataWindow && event.sender === dataWindow.webContents && event.senderFrame === event.sender.mainFrame;
}

function printDialogUrl({ title, url }) {
  const href = new URL(window.webContents.getURL());
  href.searchParams.delete('dataDialog');
  href.searchParams.set('printDialog', '1');
  href.searchParams.set('printTitle', title ?? '');
  href.searchParams.set('printUrl', url ?? '');
  href.searchParams.set('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  href.searchParams.set('language', i18n.getLanguage());
  href.searchParams.set('uiFont', uiSettings.font);
  href.searchParams.set('uiSize', uiSettings.size);
  return href.href;
}

function openPrintDialog() {
  const tab = tabs.get(active);
  const page = tab?.view?.webContents;
  if (!tab || panel || tab.home || tab.error || !page || page.isDestroyed()) return false;
  toolsMenu?.close();
  addressSuggestions?.close('dismiss');
  let title = page.getTitle() || '';
  let url = '';
  try {
    url = httpUrl(page.getURL()) || '';
  } catch {
    url = '';
  }
  if (!title && url) {
    try {
      title = new URL(url).host;
    } catch {
      title = '';
    }
  }
  printDialog.open({ page, title: title.slice(0, 300), url: url.slice(0, 2048) });
  return true;
}

async function deleteBrowserData(event, selection, minutes) {
  if (!trustDataDialog(event) || clearingData) return { error: t('data.error.unavailable') };
  const target = dataTarget;
  const matchesTarget = () => active === target.id && currentSite() === target.origin;
  if (target && !matchesTarget()) return { error: t('data.error.siteChanged') };
  clearingData = true;
  try {
    await clearBrowsingData(selection, target ? tabs.get(active)?.view?.webContents.session ?? profile : profile, browsingHistory, downloads, closedTabs, target?.origin ?? null, minutes, passwords);
    if (selection.includes('history')) {
      historyRevision++;
      historyMessage = '';
      clearTopSitesCache();
    }
    if (target && matchesTarget()) {
      const tab = tabs.get(active);
      if (selection.includes('history')) tab.skipVisitUrl = tab.view?.webContents.getURL() ?? '';
      reloadTab(tab, selection.includes('cache'));
    }
    if (selection.includes('downloads')) {
      downloads.save();
      sendDownloads();
    }
    publish();
    return {};
  } catch {
    return { error: t('data.error.partial') };
  } finally {
    clearingData = false;
  }
}

function togglePanel(name, open = panel !== name) {
  addressSuggestions.close('dismiss');
  const tab = tabs.get(active);
  if (!tab) return;
  touchTab(tab);
  if (open) {
    if (!internalPages.has(name)) return;
    if (tab.panel === 'settings' && name !== 'settings') shortcutCapture = false;
    if (name === 'settings') {
      void refreshDefaultBrowser(true);
      void refreshPerformanceCache();
    }
    if (tab.panel === name) return;
    if (tab.panel) {
      tab.panelHistory.push(tab.panel);
      tab.panelForward = [];
    }
    tab.panel = name;
    if (name === 'passwords') passwordMessage = '';
    if (tab.id === active) {
      panel = name;
      window.webContents.focus();
    }
    layout();
    publish();
    return;
  }
  if (!tab.panel) return;
  if (tab.panel === 'passwords') passwordMessage = '';
  if (tab.panel === 'settings') shortcutCapture = false;
  tab.panel = null;
  tab.panelHistory = [];
  tab.panelForward = [];
  if (tab.id === active) {
    panel = null;
    if (!tab.home && !tab.error && tab.view) tab.view.webContents.focus();
    else window.webContents.focus();
  }
  layout();
  publish();
}

function panelBack(tab) {
  if (!tab?.panel) return false;
  touchTab(tab);
  if (tab.panelHistory.length) {
    tab.panelForward.push(tab.panel);
    tab.panel = tab.panelHistory.pop();
  } else {
    tab.panel = null;
    tab.panelHistory = [];
    tab.panelForward = [];
  }
  if (tab.id === active) {
    panel = tab.panel;
    if (panel) window.webContents.focus();
    else if (!tab.home && !tab.error && tab.view) tab.view.webContents.focus();
    else window.webContents.focus();
  }
  layout();
  publish();
  return true;
}

function panelForward(tab) {
  if (!tab?.panel || !tab.panelForward.length) return false;
  touchTab(tab);
  tab.panelHistory.push(tab.panel);
  tab.panel = tab.panelForward.pop();
  if (tab.id === active) {
    panel = tab.panel;
    window.webContents.focus();
  }
  layout();
  publish();
  return true;
}

function agentSidebarWidth(winWidth) {
  if (!agentOpen) return 0;
  const rail = verticalTabBar() && !window?.isFullScreen() ? uiSettings.tabBarWidth : 0;
  const max = Math.max(agentMinWidth, Math.min(agentMaxWidth, winWidth - rail - agentMinPageWidth));
  return Math.min(Math.max(agentWidth, agentMinWidth), max);
}

function agentPage() {
  const tab = tabs.get(active);
  if (!tab || tab.home || tab.error) return null;
  const page = tab.view?.webContents;
  if (!page || page.isDestroyed()) return null;
  return httpUrl(page.getURL()) ? page : null;
}

function agentPageInfo() {
  const page = agentPage();
  if (!page) return null;
  const tab = [...tabs.values()].find(item => item.view?.webContents === page);
  return {
    url: httpUrl(page.getURL()),
    title: page.getTitle(),
    loading: page.isLoading(),
    incognito: Boolean(tab?.incognito),
  };
}

function saveAgentWidth() {
  if (agentWidthTimer) {
    clearTimeout(agentWidthTimer);
    agentWidthTimer = undefined;
  }
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'agent-width'), String(agentWidth), 'utf8');
  } catch {
    // 宽度保存失败不影响当前会话。
  }
}

function setAgentWidth(value) {
  if (!window || window.isDestroyed()) return;
  const width = Number(value);
  if (!Number.isFinite(width)) return;
  const [winWidth] = window.getContentSize();
  const rail = verticalTabBar() && !window.isFullScreen() ? uiSettings.tabBarWidth : 0;
  const max = Math.max(agentMinWidth, Math.min(agentMaxWidth, winWidth - rail - agentMinPageWidth));
  const next = Math.min(Math.max(Math.round(width), agentMinWidth), max);
  if (next === agentWidth) return;
  agentWidth = next;
  layout();
  schedulePublish();
  if (agentWidthTimer) clearTimeout(agentWidthTimer);
  agentWidthTimer = setTimeout(() => {
    agentWidthTimer = undefined;
    saveAgentWidth();
  }, 400);
  agentWidthTimer.unref?.();
}

function setAgentPosition(value) {
  const next = value === 'left' ? 'left' : 'right';
  if (next === agentPosition) return;
  agentPosition = next;
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'agent-position'), next, 'utf8');
  } catch {
    // 位置保存失败不影响当前布局。
  }
  layout();
  publish();
}

function toggleAgent(open = !agentOpen) {
  if (!window || window.isDestroyed()) return;
  const next = Boolean(open);
  if (next === agentOpen) return;
  agentOpen = next;
  addressSuggestions?.close('dismiss');
  layout();
  publish();
  const tab = tabs.get(active);
  if (agentOpen) {
    // P4/A4：侧栏打开时才挂载降级信号（powerMonitor + lag 采样器）并按策略启停常驻采集。
    activateAgentHost();
    // P2 / PF1：侧栏打开时才按需加载并创建 Agent 实例（启动路径不再加载 agent.js 与创建实例）。
    const instance = ensureAgent();
    if (instance) {
      // 浏览器启动后首次打开侧栏不延续上次对话，改为新对话；之后同一浏览器会话内保留对话进度。
      if (!agentSessionStarted) {
        agentSessionStarted = true;
        if (typeof instance.beginSession === 'function') instance.beginSession();
      }
      flushAgentState();
      send('agent:state', mergeDegradeState(instance.snapshot(), degradeSnapshot()));
    }
    window.webContents.focus();
  } else {
    // 侧栏关闭：卸载 powerMonitor 监听、停止 lag 采样器与常驻采集（保留控制器/注册表实例，不 dispose）。
    deactivateAgentHost();
    if (!panel && tab && !tab.home && !tab.error && tab.view) tab.view.webContents.focus();
  }
}

const agentBrowser = {
  pageInfo: agentPageInfo,
  page: agentPage,
  // A3 自动上下文数据源：只读 A2 页面快照缓存（不触发任何页面注入），无缓存/无痕时 snapshot 为 null；
  // 标签页只提供数量与当前计数（不读标题/URL）。
  autoContext() {
    const page = agentPage();
    const activeTab = tabs.get(active);
    const incognito = Boolean(activeTab?.incognito);
    let snapshot = null;
    // P4 降级消费（applyDegradeToContextOptions）：降级（autoCollect/diffHistory 关闭）时停用 A2 快照自动注入，
    // 只保留轻量页面信息。其余字段（eventBufferMax/eventBufferMaxBytes/artifactMax*/consoleLogMaxEntries/
    // networkCaptureMaxRecords）在宿主无配置落点：事件环形缓冲（context/events.js）、外置层（agent-artifacts.js）
    // 与各 provider 内部容量均按 PERF_BUDGET 自建，宿主不持有这些选项对象。
    let contextOptions = null;
    try {
      contextOptions = runtimeModeModule().applyDegradeToContextOptions({}, degradeSnapshot());
    } catch {
      contextOptions = null;
    }
    const allowSnapshot = !contextOptions || (contextOptions.autoCollect !== false && contextOptions.diffHistory !== false);
    if (!incognito && page && !page.isDestroyed() && allowSnapshot) {
      try {
        snapshot = require('./page-snapshot').snapshotCache.get(page.id) || null;
      } catch {
        snapshot = null;
      }
    }
    return {
      snapshot,
      tabs: [...tabs.values()].map(item => ({ active: item.id === active })),
      incognito,
    };
  },
  // 仅返回当前页面来源可用的已保存账号（不含密码），供 Agent 选择后按来源校验读取凭据。
  savedLogins() {
    const page = agentPage();
    if (!page) return { error: t('agent.error.noPage') };
    const tab = [...tabs.values()].find(item => item.view?.webContents === page);
    if (tab?.incognito) return { error: t('agent.error.incognitoPassword') };
    if (!passwords) return { error: t('agent.error.passwordsUnavailable') };
    return { candidates: passwords.autofillCandidates(page.getURL()) };
  },
  savedLoginCredential(id) {
    const page = agentPage();
    if (!page || typeof id !== 'string') return null;
    const tab = [...tabs.values()].find(item => item.view?.webContents === page);
    if (tab?.incognito || !passwords) return null;
    return passwords.autofillCredential(id, page.getURL());
  },
  // A5 截图：捕获当前视口（或整页）并按性能预算降采样/压缩；压缩在异步分片里完成，不阻塞主线程 >50ms。
  // 返回 { base64, mimeType, width, height, bytes, fullPage, ... }；图像本体不落盘、不进日志。
  async captureScreenshot(options) {
    const page = agentPage();
    if (!page) return { error: t('agent.error.noPage') };
    let capture;
    try {
      capture = require('./agent-screenshot');
    } catch {
      return { error: t('agent.error.screenshotUnavailable') };
    }
    return capture.captureScreenshot(page, { fullPage: options?.fullPage === true, nativeImage });
  },
  snapshot() {
    const adblock = adBlocker?.state();
    return {
      theme: { mode: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors },
      language: { current: i18n.getLanguage(), preference: i18n.getPreference() },
      font: { ...fontSettings },
      performance: performanceSummary(),
      adblock: adblock ? {
        enabled: adblock.enabled,
        updating: adblock.updating,
        rules: adblock.rules.map(rule => ({ id: rule.id, name: rule.name, enabled: rule.enabled })),
        customUrlCount: adblock.customUrls.length,
      } : null,
      security: agentSecurityState(),
      bookmarkBarMode,
      zoomFactor: pageControls.state().zoomFactor,
      panel,
      agentOpen,
      bookmarksCount: bookmarks.filter(item => item.url).length,
      tabs: [...tabs.values()].map(item => {
        const state = tabState(item);
        return { id: item.id, title: state.title, url: state.url, active: item.id === active, loading: state.loading, incognito: item.incognito };
      }),
      currentPage: agentPageInfo(),
    };
  },
  async control(name, args) {
    const input = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'set_theme': {
        if (!['system', 'light', 'dark'].includes(input.mode)) return { error: 'mode 只能是 system、light 或 dark' };
        setTheme(input.mode);
        return { ok: true, theme: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors };
      }
      case 'set_language': {
        if (!['zh-CN', 'en-US', 'system'].includes(input.language)) return { error: 'language 只能是 zh-CN、en-US 或 system' };
        setLanguage(input.language);
        return { ok: true, language: i18n.getLanguage(), preference: i18n.getPreference() };
      }
      case 'set_font': {
        const patch = {};
        for (const key of ['size', 'standard', 'serif', 'sansSerif', 'monospace', 'math']) {
          if (input[key] !== undefined) patch[key] = input[key];
        }
        if (!Object.keys(patch).length) return { error: '没有提供要修改的字体字段' };
        setFontSettings(patch);
        return { ok: true, font: { ...fontSettings } };
      }
      case 'set_adblock': {
        if (typeof input.enabled !== 'boolean') return { error: 'enabled 必须是布尔值' };
        adBlocker?.setEnabled(input.enabled);
        return { ok: true, adblock: adBlocker?.state().enabled };
      }
      case 'set_performance': {
        const fields = ['hardwareAcceleration', 'backgroundThrottling', 'tabSleep', 'tabSleepMinutes'];
        const patch = {};
        for (const key of fields) {
          const snake = key.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase());
          const raw = input[key] !== undefined ? input[key] : input[snake];
          if (raw === undefined) continue;
          if (key === 'tabSleepMinutes') {
            if (!TAB_SLEEP_MINUTES.includes(raw)) return { error: 'tabSleepMinutes 只能是 5、15、30 或 60' };
          } else if (typeof raw !== 'boolean') {
            return { error: key + ' 必须是布尔值' };
          }
          patch[key] = raw;
        }
        if (!Object.keys(patch).length) return { error: '没有提供要修改的性能选项' };
        setPerformanceSettings(patch);
        if (performanceMessage) return { error: t(performanceMessage) };
        const performance = performanceSummary();
        return {
          ok: true,
          performance,
          ...(performance.restartRequired ? { note: '硬件加速更改需要重启浏览器后生效' } : {}),
        };
      }
      case 'set_security': {
        if (!security) return { error: '安全设置当前不可用' };
        const parsed = normalizeSecurityPatch(input, security.settings());
        if (parsed.error) return { error: parsed.error };
        if (parsed.reset) {
          security.reset();
          const message = security.snapshot().message;
          if (message) return { error: message };
          return { ok: true, security: agentSecurityState() };
        }
        security.update(parsed.patch);
        const message = security.snapshot().message;
        if (message) return { error: message };
        return { ok: true, security: agentSecurityState() };
      }
      case 'set_bookmark_bar_mode': {
        if (!['home', 'always', 'never'].includes(input.mode)) return { error: 'mode 只能是 home、always 或 never' };
        setBookmarkBarMode(input.mode);
        return { ok: true, bookmarkBarMode };
      }
      case 'zoom_page': {
        const actions = { in: 'zoom-in', out: 'zoom-out', reset: 'zoom-reset' };
        if (!actions[input.action]) return { error: 'action 只能是 in、out 或 reset' };
        if (!agentPage() || panel) return { error: '当前没有可缩放的网页' };
        pageControls.act(actions[input.action]);
        return { ok: true, zoomFactor: pageControls.state().zoomFactor };
      }
      case 'open_panel': {
        if (typeof input.panel !== 'string' || !internalPages.has(input.panel)) return { error: '不支持的面板: ' + input.panel };
        togglePanel(input.panel, true);
        return { ok: true, panel };
      }
      case 'close_panel': {
        if (panel) togglePanel(panel, false);
        return { ok: true, panel };
      }
      case 'navigate': {
        if (typeof input.url !== 'string' || !input.url.trim()) return { error: 'url 不能为空' };
        const url = httpUrl(input.url.trim()) || address(input.url.trim());
        if (!httpUrl(url)) return { error: '无效的网址（仅支持 http/https）' };
        const tab = tabs.get(active);
        if (!tab) return { error: '没有可用标签页' };
        navigate(tab, url);
        return { ok: true, url };
      }
      case 'open_tab': {
        const url = httpUrl(typeof input.url === 'string' ? input.url.trim() : '');
        if (!url) return { error: '无效的网址（仅支持 http/https）' };
        createTab(url, true);
        return { ok: true, url };
      }
      case 'close_tab': {
        if (!tabs.has(active)) return { error: '没有可关闭的标签页' };
        close(active);
        return { ok: true };
      }
      case 'page_history': {
        const page = agentPage();
        if (!page) return { error: '当前没有打开的网页' };
        if (input.action === 'back') {
          if (!page.navigationHistory.canGoBack()) return { error: '无法后退' };
          page.navigationHistory.goBack();
        } else if (input.action === 'forward') {
          if (!page.navigationHistory.canGoForward()) return { error: '无法前进' };
          page.navigationHistory.goForward();
        } else if (input.action === 'reload') {
          page.reload();
        } else {
          return { error: 'action 只能是 back、forward 或 reload' };
        }
        return { ok: true };
      }
      case 'add_bookmark': {
        const page = agentPage();
        const url = typeof input.url === 'string' && input.url.trim() ? httpUrl(input.url.trim()) : page ? httpUrl(page.getURL()) : null;
        if (!url) return { error: '没有可收藏的网址' };
        const existing = bookmarks.find(item => item.url === url);
        if (existing) return { ok: true, existed: true, url, title: existing.title };
        const title = (typeof input.title === 'string' && input.title.trim().slice(0, 256)) ||
          (page && page.getURL() === url && page.getTitle()) || url;
        const favicon = page && page.getURL() === url ? tabs.get(active)?.favicon : undefined;
        saveBookmarks([...bookmarks, { url, title, ...(favicon && { favicon }) }]);
        return { ok: true, url, title };
      }
      case 'remove_bookmark': {
        const page = agentPage();
        const url = typeof input.url === 'string' && input.url.trim() ? httpUrl(input.url.trim()) : page ? httpUrl(page.getURL()) : null;
        if (!url) return { error: '没有可删除的网址' };
        if (!bookmarks.some(item => item.url === url)) return { error: '未找到对应书签' };
        saveBookmarks(bookmarks.filter(item => item.url !== url));
        return { ok: true, url };
      }
      case 'update_bookmark': {
        const page = agentPage();
        const target = typeof input.url === 'string' && input.url.trim() ? httpUrl(input.url.trim()) : page ? httpUrl(page.getURL()) : null;
        if (!target) return { error: '没有可修改的网址' };
        const existing = bookmarks.find(item => item.url === target);
        if (!existing) return { error: '未找到对应书签' };
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 256) : existing.title;
        const nextUrl = typeof input.new_url === 'string' && input.new_url.trim() ? httpUrl(input.new_url.trim()) : existing.url;
        if (!nextUrl) return { error: '无效的新网址（仅支持 http/https）' };
        if (!title) return { error: '标题不能为空' };
        if (title === existing.title && nextUrl === existing.url) return { ok: true, unchanged: true, bookmark: { title, url: nextUrl } };
        try {
          saveBookmarks(updateBookmarks(bookmarks, 'bookmark-edit', { key: existing.url, title, url: nextUrl }, httpUrl));
        } catch (error) {
          return { error: error.message };
        }
        return { ok: true, bookmark: { title, url: nextUrl } };
      }
      case 'switch_tab': {
        const list = [...tabs.values()];
        if (!list.length) return { error: '没有可用标签页' };
        let target;
        if (Number.isInteger(input.index)) target = list[input.index - 1];
        else if (typeof input.title === 'string' && input.title.trim()) {
          const query = input.title.trim().toLowerCase();
          target = list.find(item => String(tabState(item).title ?? '').toLowerCase().includes(query));
        } else if (typeof input.url === 'string' && input.url.trim()) {
          const query = input.url.trim().toLowerCase();
          target = list.find(item => String(tabState(item).url ?? '').toLowerCase().includes(query));
        }
        if (!target) return { error: '未找到匹配的标签页' };
        select(target.id);
        const state = tabState(target);
        return { ok: true, id: target.id, title: state.title, url: state.url };
      }
      case 'list_bookmarks': {
        const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
        const allFolders = bookmarkFolderList(bookmarks);
        const pathById = new Map(allFolders.map(folder => [folder.id, folder.path]));
        const pages = bookmarks.filter(item => item.url);
        const rows = pages
          .map(item => ({ item, path: pathById.get(item.parentId) ?? '' }))
          .filter(({ item, path }) => !query
            || item.title.toLowerCase().includes(query)
            || item.url.toLowerCase().includes(query)
            || path.toLowerCase().includes(query))
          .slice(0, 60)
          .map(({ item, path }) => ({ title: item.title, url: item.url, ...(path ? { folder: path } : {}) }));
        return {
          total: pages.length,
          folderCount: allFolders.length,
          folders: allFolders,
          count: rows.length,
          bookmarks: rows,
        };
      }
      case 'create_bookmark_folder': {
        const title = typeof input.title === 'string' ? input.title.trim().slice(0, 256) : '';
        if (!title) return { error: t('bookmarks.error.invalidFolder') };
        let parentId;
        if (input.parent !== undefined && input.parent !== null && String(input.parent).trim() !== '') {
          const resolved = resolveBookmarkFolder(bookmarks, String(input.parent));
          if (resolved.error) return { error: resolved.error };
          if (!resolved.folder) return { error: '父文件夹无效' };
          parentId = resolved.folder.id;
        }
        const existing = bookmarks.find(item => item.id && item.parentId === parentId && item.title === title);
        if (existing) {
          return { ok: true, existed: true, folder: { id: existing.id, title: existing.title, path: bookmarkFolderPath(bookmarks, existing.id) } };
        }
        if (!bookmarkPath) return { error: t('bookmark.error.storageUnavailable') };
        let next;
        try {
          next = updateBookmarks(bookmarks, 'bookmark-folder-add', { title, parentId }, httpUrl);
        } catch (error) {
          return { error: error.message };
        }
        saveBookmarks(next);
        if (bookmarks !== next) return { error: bookmarkMessage || t('bookmark.error.saveFailed') };
        const created = next[0];
        return { ok: true, folder: { id: created.id, title: created.title, path: bookmarkFolderPath(bookmarks, created.id) } };
      }
      case 'move_bookmark': {
        const hasFolder = typeof input.folder === 'string' && input.folder.trim() !== '';
        const hasUrl = typeof input.url === 'string' && input.url.trim() !== '';
        if (hasFolder && hasUrl) return { error: 'url 和 folder 只能传一个' };
        let key;
        let label;
        if (hasFolder) {
          const resolved = resolveBookmarkFolder(bookmarks, input.folder);
          if (resolved.error) return { error: resolved.error };
          if (!resolved.folder) return { error: 'folder 不能为空' };
          key = resolved.folder.id;
          label = { type: 'folder', title: resolved.folder.title, path: resolved.path };
        } else {
          const page = agentPage();
          const url = hasUrl ? httpUrl(input.url.trim()) : page ? httpUrl(page.getURL()) : null;
          if (!url) return { error: hasUrl ? '无效的网址（仅支持 http/https）' : '没有可移动的书签' };
          const existing = bookmarks.find(item => item.url === url);
          if (!existing) return { error: '未找到对应书签' };
          key = existing.id ?? existing.url;
          label = { type: 'bookmark', title: existing.title, url: existing.url };
        }
        let parentId;
        if (input.target !== undefined && input.target !== null && String(input.target).trim() !== '') {
          const resolved = resolveBookmarkFolder(bookmarks, String(input.target));
          if (resolved.error) return { error: resolved.error };
          if (!resolved.folder) return { error: 'target 不能为空' };
          parentId = resolved.folder.id;
        }
        const current = bookmarks.find(item => (item.id ?? item.url) === key);
        if (current && current.parentId === parentId) {
          return {
            ok: true, unchanged: true, type: label.type, title: label.title,
            ...(label.url ? { url: label.url } : {}),
            folder: label.type === 'folder' ? label.path : (parentId ? bookmarkFolderPath(bookmarks, parentId) : ''),
          };
        }
        if (!bookmarkPath) return { error: t('bookmark.error.storageUnavailable') };
        let next;
        try {
          next = updateBookmarks(bookmarks, 'bookmark-move', { keys: [key], parentId }, httpUrl);
        } catch (error) {
          return { error: error.message };
        }
        saveBookmarks(next);
        if (bookmarks !== next) return { error: bookmarkMessage || t('bookmark.error.saveFailed') };
        const folder = label.type === 'folder' ? bookmarkFolderPath(bookmarks, key) : (parentId ? bookmarkFolderPath(bookmarks, parentId) : '');
        return {
          ok: true, type: label.type, title: label.title,
          ...(label.url ? { url: label.url } : {}),
          folder,
        };
      }
      case 'search_history': {
        if (!browsingHistory) return { error: '历史记录不可用' };
        const query = typeof input.query === 'string' ? input.query.trim() : '';
        if (!query) return { error: 'query 不能为空' };
        const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 30);
        const result = browsingHistory.list(query, 0);
        return { rows: (result.rows ?? []).slice(0, limit).map(row => ({ title: row.title, url: row.url, visitedAt: row.visitedAt })) };
      }
      case 'clear_history': {
        if (!browsingHistory) return { error: '历史记录不可用' };
        const range = input.range === undefined || input.range === null || input.range === '' ? 'all' : input.range;
        if (typeof range !== 'string' || (range !== 'all' && !Object.prototype.hasOwnProperty.call(HISTORY_RANGE_MINUTES, range))) {
          return { error: 'range 只能是 15m、1h、24h、7d、4w 或 all' };
        }
        const now = Date.now();
        let since = range === 'all' ? 0 : now - HISTORY_RANGE_MINUTES[range] * 60000;
        let until = 0;
        if (input.after !== undefined && input.after !== null && input.after !== '') {
          const value = parseAgentTime(input.after);
          if (!Number.isFinite(value)) return { error: 'after 时间格式无效（需为 ISO 8601）' };
          since = value;
        }
        if (input.before !== undefined && input.before !== null && input.before !== '') {
          const value = parseAgentTime(input.before);
          if (!Number.isFinite(value)) return { error: 'before 时间格式无效（需为 ISO 8601）' };
          until = value;
        }
        if (until && since >= until) return { error: 'after 必须早于 before' };
        const site = typeof input.site === 'string' ? input.site.trim() : '';
        if (input.site !== undefined && input.site !== null && typeof input.site !== 'string') {
          return { error: 'site 必须是字符串' };
        }
        let deleted = 0;
        try {
          deleted = browsingHistory.clearFiltered({ since, until, ...(site ? { site } : {}) });
        } catch (error) {
          return { error: error instanceof TypeError ? 'site 参数无效' : '无法清除历史记录' };
        }
        if (deleted > 0) {
          historyMessage = '';
          historyRevision++;
          clearTopSitesCache();
          publish();
        }
        return {
          ok: true,
          deleted,
          range,
          ...(since ? { since: new Date(since).toISOString() } : {}),
          ...(until ? { before: new Date(until).toISOString() } : {}),
          ...(site ? { site } : {}),
        };
      }
      default:
        return { error: '未知控制动作: ' + name };
    }
  },
};

// P3 / PF7：agent 实例按需创建（启动路径只注册 IPC 与轻量状态）。
// 首次打开侧栏（toggleAgent）、查询状态（state）、发消息或策略/审计动作时才 require('./agent') 并实例化；
// 存储初始化、策略/设置文件读取、审计存储与事件订阅都随之延后到真正使用时。
function ensureAgent() {
  if (agent) return agent;
  const { createAgent } = require('./agent');
  // A4：provider 注册表随首次创建 Agent 时再创建并注册（只注册不启动、不订阅，空闲零开销）。
  const providers = ensureContextProviders();
  agent = createAgent({
    getAI: () => ai,
    browser: agentBrowser,
    selectionFile: path.join(app.getPath('userData'), 'agent-model.json'),
    settingsFile: path.join(app.getPath('userData'), 'agent-settings.json'),
    policyFile: agentPolicyFile(),
    runtimeMode: 'standard',
    dataDir: path.join(app.getPath('userData'), 'agent'),
    // A4 常驻数据源注册表（由 syncCollectors 按侧栏开关/性能开关/降级状态 start/stop）。
    providers,
    // A11 长期记忆落盘 + safeStorage 加密（不可用时由记忆模块按 L1 明文 / 拒绝 L2 落盘策略处理）。
    memoryFile: path.join(app.getPath('userData'), 'agent', 'memory.bin'),
    memoryEncryption: createMemoryEncryption(),
    // S9 审计日志落盘 + safeStorage 加密（不可用时明文 JSON）。
    auditFile: path.join(app.getPath('userData'), 'agent-audit.json'),
    auditEncryption: createAuditEncryption(),
    onChange: state => queueAgentState(mergeDegradeState(state, degradeSnapshot())),
    onDelta: delta => send('agent:delta', delta),
  });
  // A4 网络事件上游：注入当前活动标签 id 解析器（network-capture 与本处共享 agent-host 模块状态）。
  setActiveTabIdResolver(() => active);
  return agent;
}

async function manageAgent(event, action, value) {
  if (!trustShell(event)) return { error: t('common.error.notAllowed') };
  // P4：降级状态查询不创建 Agent 实例（设置页等可在侧栏未打开时读取）。
  if (action === 'degrade-state') return { degrade: degradeSnapshot() };
  const instance = ensureAgent();
  if (!instance) return { error: t('agent.error.notReady') };
  if (action === 'state') return { state: mergeDegradeState(instance.snapshot(), degradeSnapshot()) };
  if (action === 'send') {
    // 首次发送时才创建实例，需等待会话/技能异步初始化完成后再入队，避免误报“尚未就绪”。
    if (typeof instance.whenReady === 'function') await instance.whenReady();
    return instance.send(value);
  }
  if (action === 'cancel') return instance.cancel();
  if (action === 'confirm-tool') return instance.confirmTool(value);
  if (action === 'reset') return instance.reset();
  if (action === 'select-model') return instance.selectModel(value);
  if (action === 'set-max-steps') return instance.setMaxSteps(value);
  if (action === 'set-context-window') return instance.setContextWindow(value);
  if (action === 'open-chat') return instance.openChat(value);
  if (action === 'delete-chat') return instance.deleteChat(value);
  if (action === 'rename-chat') return instance.renameChat(value);
  if (action === 'save-skill') return instance.saveSkill(value);
  if (action === 'delete-skill') return instance.deleteSkill(value);
  // A9 工具调用 trace 查询/导出/清理与 A8 任务续跑：核心侧方法可能尚未提供，缺失时返回 invalidAction。
  if (action === 'trace-stats') {
    if (typeof instance.traceStats !== 'function') return { error: t('agent.error.invalidAction') };
    return { trace: instance.traceStats() };
  }
  if (action === 'trace-list') {
    if (typeof instance.traceTasks !== 'function') return { error: t('agent.error.invalidAction') };
    return { trace: instance.traceTasks() };
  }
  if (action === 'trace-get') {
    if (typeof instance.traceTask !== 'function') return { error: t('agent.error.invalidAction') };
    return { trace: instance.traceTask(value && typeof value === 'object' ? value.id : undefined) };
  }
  if (action === 'trace-export') {
    if (typeof instance.traceExport !== 'function') return { error: t('agent.error.invalidAction') };
    return { trace: instance.traceExport(value && typeof value === 'object' ? value.format : undefined) };
  }
  if (action === 'trace-clear') {
    if (typeof instance.traceClear !== 'function') return { error: t('agent.error.invalidAction') };
    return { trace: instance.traceClear() };
  }
  if (action === 'task-continue') {
    if (typeof instance.continueTask !== 'function') return { error: t('agent.error.invalidAction') };
    const extraTokens = typeof value === 'number' ? value
      : (value && typeof value === 'object' ? value.extraTokens : undefined);
    return instance.continueTask(extraTokens);
  }
  // S9/S13 审计与权限中心（供设置页/测试使用）；策略读写校验与回灌见 agent-policy-actions.js。
  {
    const { handleAgentPolicyAction, isPolicyAction } = require('./agent-policy-actions');
    if (isPolicyAction(action)) {
      const result = handleAgentPolicyAction(instance, action, value, { policyFile: agentPolicyFile() });
      // S13 性能开关/降级阈值变更后立即同步：performanceFirst → 手动降级；autoCollection/降级 → 采集启停。
      if (!result || !result.error) syncDegradeFromPolicy();
      return result;
    }
  }
  if (action === 'audit-query') {
    if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
      return { error: t('agent.error.invalidAction') };
    }
    return { audit: instance.auditQuery(value ?? {}) };
  }
  if (action === 'audit-export') {
    const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const format = typeof input.format === 'string' ? input.format.trim().toLowerCase() : 'json';
    if (format !== 'json' && format !== 'csv') return { error: t('agent.error.invalidAction') };
    if (input.filter !== undefined && input.filter !== null && (typeof input.filter !== 'object' || Array.isArray(input.filter))) {
      return { error: t('agent.error.invalidAction') };
    }
    return { audit: instance.auditExport(format, input.filter ?? {}) };
  }
  if (action === 'audit-clear') return { audit: instance.auditClear(), stats: instance.auditStats() };
  if (action === 'audit-stats') return { audit: instance.auditStats() };
  return { error: t('agent.error.invalidAction') };
}

// safeStorage 异步可用性缓存：Electron 已弃用同步 isEncryptionAvailable()，
// 启动（app ready 后、创建窗口前）异步探测一次并缓存，供同步构造加密适配器的调用方复用。
let safeStorageReady = null;
async function probeSafeStorage() {
  try {
    const storage = require('electron')?.safeStorage;
    if (!storage || typeof storage.isAsyncEncryptionAvailable !== 'function') {
      safeStorageReady = false;
      return;
    }
    safeStorageReady = Boolean(await storage.isAsyncEncryptionAvailable());
  } catch {
    safeStorageReady = false;
  }
}

// safeStorage 异步加密适配（审计与记忆共用）：不可用 / linux basic_text 时返回 null，由调用方按各自策略处理。
function createSafeStorageAdapter() {
  try {
    if (safeStorageReady !== true) return null;
    const electron = require('electron');
    const storage = electron?.safeStorage;
    if (!storage ||
      typeof storage.encryptStringAsync !== 'function' ||
      typeof storage.decryptStringAsync !== 'function') {
      return null;
    }
    if (process.platform === 'linux' &&
      typeof storage.getSelectedStorageBackend === 'function' &&
      storage.getSelectedStorageBackend() === 'basic_text') {
      return null;
    }
    return {
      encrypt: text => storage.encryptStringAsync(text),
      decrypt: buffer => storage.decryptStringAsync(buffer).then(result => (result && typeof result === 'object' ? result.result : result)),
    };
  } catch {
    return null;
  }
}

// S9 审计文件加密适配（safeStorage 异步接口；不可用/linux basic_text 时返回 null，由审计模块按明文落盘）。
function createAuditEncryption() {
  return createSafeStorageAdapter();
}

// A11 记忆加密适配：agent-memory.js 的 encryption 适配器（{ encrypt, decrypt }，支持同步或 Promise 返回值）。
function createMemoryEncryption() {
  return createSafeStorageAdapter();
}

// ---------------------------------------------------------------------------
// A4 Provider 宿主侧 / P4 降级控制 / A7 入口 接线
// ---------------------------------------------------------------------------

function agentPolicyFile() {
  return path.join(app.getPath('userData'), 'agent-policy.json');
}

function runtimeModeModule() {
  if (!runtimeMode) runtimeMode = require('./context/runtime-mode');
  return runtimeMode;
}

// 读取落盘策略设置（缺失/损坏由 loadPolicySettings 回退默认，不抛错）；只在侧栏开关、策略动作后等低频时机调用。
function readAgentPolicySettings() {
  try {
    return require('./agent-policy-store').loadPolicySettings(agentPolicyFile()).settings;
  } catch {
    return null;
  }
}

// P4 降级快照：controller 尚未创建（侧栏从未打开）时返回与 controller.snapshot() 同形状的静态默认。
function degradeSnapshot() {
  if (degradeController) {
    try {
      return degradeController.snapshot();
    } catch {
      // 回退静态默认
    }
  }
  return defaultDegradeSnapshot();
}

function ensureDegrade() {
  if (degradeController) return degradeController;
  const { createDegradeController } = runtimeModeModule();
  const policy = readAgentPolicySettings();
  degradeController = createDegradeController({
    thresholds: degradeThresholdsFromPolicy(policy),
    // degrade/recover/reason-change/preference/power：同步采集开关并推送新 state。
    onEvent: () => handleDegradeChange(),
  });
  return degradeController;
}

function handleDegradeChange() {
  // 降级触发立即 stopAll；恢复且允许时 startAll（均只在侧栏打开时生效）。
  syncCollectors();
  if (agentOpen && agent) {
    try {
      queueAgentState(mergeDegradeState(agent.snapshot(), degradeSnapshot()));
    } catch {
      // 推送失败不影响状态机
    }
  }
}

// 策略动作（policy-set-performance / policy-reset 等）落盘后同步性能开关与降级阈值。
function syncDegradeFromPolicy() {
  const policy = readAgentPolicySettings();
  const thresholds = degradeThresholdsFromPolicy(policy);
  if (degradeController && !thresholdsMatch(degradeController.thresholds, thresholds)) {
    // 阈值变更：重建控制器（采样器/电源监听通过闭包读 degradeController，无需重挂）。
    try { degradeController.dispose(); } catch {}
    degradeController = null;
  }
  if (agentOpen) ensureDegrade();
  if (degradeController) {
    try { degradeController.setPreferPerformance(Boolean(policy?.performance?.performanceFirst)); } catch {}
  }
  if (!agentOpen) return;
  syncCollectors();
  if (agent) queueAgentState(mergeDegradeState(agent.snapshot(), degradeSnapshot()));
}

// 仅侧栏打开期间挂载：powerMonitor 电源/锁屏信号 + 事件循环延迟采样器（关闭时全部卸载/停止）。
function attachDegradeSignals() {
  if (degradeSignalsAttached) return;
  degradeSignalsAttached = true;
  try {
    const { powerMonitor } = require('electron');
    if (powerMonitor && typeof powerMonitor.on === 'function') {
      const listeners = {
        onBattery: () => { try { degradeController?.setPowerState({ lowPower: true }); } catch {} },
        onAc: () => { try { degradeController?.setPowerState({ lowPower: false }); } catch {} },
        // 挂起/锁屏视为后台节流（恢复/解锁后解除）；未提供的事件名在 Electron 上为合法事件。
        onSuspend: () => { try { degradeController?.setPowerState({ backgroundThrottled: true }); } catch {} },
        onResume: () => { try { degradeController?.setPowerState({ backgroundThrottled: false }); } catch {} },
        onLock: () => { try { degradeController?.setPowerState({ backgroundThrottled: true }); } catch {} },
        onUnlock: () => { try { degradeController?.setPowerState({ backgroundThrottled: false }); } catch {} },
      };
      powerMonitor.on('on-battery', listeners.onBattery);
      powerMonitor.on('on-ac', listeners.onAc);
      powerMonitor.on('suspend', listeners.onSuspend);
      powerMonitor.on('resume', listeners.onResume);
      powerMonitor.on('lock-screen', listeners.onLock);
      powerMonitor.on('unlock-screen', listeners.onUnlock);
      degradePowerListeners = listeners;
      if (typeof powerMonitor.isOnBatteryPower === 'function') {
        try {
          if (powerMonitor.isOnBatteryPower()) degradeController?.setPowerState({ lowPower: true });
        } catch {}
      }
    }
  } catch {
    degradePowerListeners = null;
  }
  try {
    const { createLagSampler } = runtimeModeModule();
    if (!lagSampler) lagSampler = createLagSampler({ intervalMs: 1000 });
    if (!lagSampler.isActive()) lagSampler.start(lag => { try { degradeController?.sample(lag); } catch {} });
  } catch {
    // 采样器不可用时仅失去事件循环延迟自动降级，其余信号照常工作。
  }
}

function detachDegradeSignals() {
  if (!degradeSignalsAttached) return;
  degradeSignalsAttached = false;
  const listeners = degradePowerListeners;
  degradePowerListeners = null;
  if (listeners) {
    try {
      const { powerMonitor } = require('electron');
      if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
        powerMonitor.removeListener('on-battery', listeners.onBattery);
        powerMonitor.removeListener('on-ac', listeners.onAc);
        powerMonitor.removeListener('suspend', listeners.onSuspend);
        powerMonitor.removeListener('resume', listeners.onResume);
        powerMonitor.removeListener('lock-screen', listeners.onLock);
        powerMonitor.removeListener('unlock-screen', listeners.onUnlock);
      }
    } catch {}
  }
  try { lagSampler?.stop(); } catch {}
}

function activateAgentHost() {
  const controller = ensureDegrade();
  // 性能开关：策略 performanceFirst 为真时立即手动降级（reason='prefer-performance'）。
  const policy = readAgentPolicySettings();
  try { controller.setPreferPerformance(Boolean(policy?.performance?.performanceFirst)); } catch {}
  attachDegradeSignals();
  syncCollectors();
}

function deactivateAgentHost() {
  detachDegradeSignals();
  try { providerRegistry?.stopAll(); } catch {}
}

// 常驻采集启停：侧栏打开 + 策略 autoCollection 开启 + 未降级 时才 startAll，否则 stopAll（保留实例）。
function syncCollectors() {
  if (!agentOpen) {
    try { providerRegistry?.stopAll(); } catch {}
    return;
  }
  const policy = readAgentPolicySettings();
  const degrade = degradeSnapshot();
  if (!shouldStartCollectors({ open: agentOpen, policy, degrade })) {
    try { providerRegistry?.stopAll(); } catch {}
    return;
  }
  const registry = ensureContextProviders();
  let started = [];
  try { started = registry.startAll() || []; } catch { started = []; }
  // storage provider 不订阅事件（events=[]）：启动后主动刷新一次摘要（仅自动采集开启且未降级时）。
  if (started.includes('storage')) {
    try { registry.get('storage')?.refresh?.(); } catch {}
  }
}

// A4 provider 注册表（懒创建）：只创建并注册内置 provider，不启动、不订阅，零定时器/零监听。
function ensureContextProviders() {
  if (providerRegistry) return providerRegistry;
  const { createProviderRegistry } = require('./context/providers');
  const { registerBuiltinProviders } = require('./context/providers/builtin');
  providerRegistry = createProviderRegistry({
    subscribe: (events, handler) => agentEvents.subscribe(events, handler),
  });
  let redact = null;
  try { redact = require('./redact'); } catch { redact = null; }
  registerBuiltinProviders(providerRegistry, {
    readStorage: readActiveStorage,
    captureTab: captureTabSummary,
    releaseSnapshot: releaseTabSnapshot,
    // network 事件上游只发布摘要（无响应体），无需 externalize；未注入时 network provider 不保存任何响应体内容。
    redact: redact ? text => redact.redactTextWithPlaceholders(text, redact.createRedactionContext()) : undefined,
    redactUrl: redact ? url => redact.redactPageUrl(url, { context: redact.createRedactionContext() }) : undefined,
    now: Date.now,
  });
  return providerRegistry;
}

// 读取当前活动标签页的 localStorage / sessionStorage 摘要（只读、限量、截断；无痕/内部页/休眠返回空）。
async function readActiveStorage() {
  const tab = tabs.get(active);
  const page = tab?.view?.webContents;
  if (!tab || tab.incognito || panel || tab.home || tab.error || tab.sleeping || !page || page.isDestroyed()) {
    return { localStorage: {}, sessionStorage: {} };
  }
  if (!httpUrl(page.getURL())) return { localStorage: {}, sessionStorage: {} };
  try {
    const raw = await page.executeJavaScript(STORAGE_SUMMARY_SCRIPT, true);
    return normalizeStorageSnapshot(raw);
  } catch {
    return { localStorage: {}, sessionStorage: {} };
  }
}

// tabs provider 的采集回调：优先读 A2 快照缓存（不额外注入页面）；无缓存时只返回轻量标题/URL（summary 留空）。
function captureTabSummary(tabId) {
  const tab = tabs.get(tabId);
  const page = tab?.view?.webContents;
  if (!tab || tab.incognito || tab.home || tab.error || tab.sleeping || !page || page.isDestroyed()) return null;
  const url = httpUrl(page.getURL());
  if (!url) return null;
  const capturedAt = Date.now();
  try {
    const resolved = require.resolve('./page-snapshot');
    if (require.cache[resolved]) {
      const mod = require('./page-snapshot');
      const snapshot = mod.snapshotCache.get(tabId) || mod.snapshotCache.get(page.id) || null;
      if (snapshot) {
        let summary = typeof snapshot.summary === 'string' ? snapshot.summary : '';
        if (!summary && typeof mod.formatSummary === 'function') {
          try {
            const formatted = mod.formatSummary(snapshot);
            if (typeof formatted === 'string') summary = formatted;
          } catch {
            summary = '';
          }
        }
        return {
          title: typeof snapshot.title === 'string' && snapshot.title ? snapshot.title : (page.getTitle() || ''),
          url: typeof snapshot.url === 'string' && snapshot.url ? snapshot.url : url,
          summary,
          capturedAt: typeof snapshot.capturedAt === 'number' && snapshot.capturedAt > 0 ? snapshot.capturedAt : capturedAt,
        };
      }
    }
  } catch {
    // 快照缓存不可用时回退轻量摘要。
  }
  return { title: page.getTitle() || '', url, summary: '', capturedAt };
}

// tabs provider 的清理回调：标签关闭/休眠时释放该标签关联的 A2 快照缓存（仅当 page-snapshot 已加载）。
function releaseTabSnapshot(tabId) {
  try {
    const resolved = require.resolve('./page-snapshot');
    if (!require.cache[resolved]) return;
    const { snapshotCache } = require('./page-snapshot');
    snapshotCache.invalidate(tabId);
    const tab = tabs.get(tabId);
    const pageId = tab?.view?.webContents?.id;
    if (Number.isInteger(pageId)) snapshotCache.invalidate(pageId);
  } catch {
    // 缓存不可用时忽略。
  }
}

// downloads.js 钩子 → download:start / download:done 摘要事件（无订阅者时不分配 payload）。
function publishDownloadEvent(type, row) {
  try {
    if (!agentEvents.subscriberCount()) return;
    const payload = downloadEventPayload(row);
    if (payload) agentEvents.publish(type, payload);
  } catch {
    // 发布异常不影响下载流程
  }
}

// A7 统一入口：打开侧栏并立即 flush 状态，再发送 'agent:entry' 给渲染端。
function handleAgentEntry(action, text) {
  if (!window || window.isDestroyed()) return;
  if (!isAgentEntryAction(action)) return;
  const entry = { action, text: normalizeEntryText(text) };
  if (!agentOpen) toggleAgent(true);
  else {
    ensureAgent();
    flushAgentState();
  }
  send('agent:entry', entry);
}

// A7 廉价 AI 可用判定（不创建 agent 实例、不读盘解密）：优先看已加载 AI 服务的内存配置（最轻），
// AI 服务尚未加载完成时回退读取已存在 agent 实例的当前可用模型。
function isAiConfigured() {
  if (ai && typeof ai.read === 'function') {
    try {
      const state = ai.read();
      return Boolean(state && Array.isArray(state.providers) &&
        state.providers.some(item => item.enabled && Array.isArray(item.models) && item.models.length));
    } catch {
      return false;
    }
  }
  if (agent) {
    try {
      const snapshot = agent.snapshot?.();
      if (snapshot?.selection?.providerId && snapshot?.selection?.model) return true;
    } catch {
      // 判定失败按未配置处理
    }
  }
  return false;
}

// A7 右键菜单 AI 入口（顶部 4 项）：enabled 规则由 agent-entries.buildSelectionEntryItems 决定。
function buildAgentEntryMenuItems(selectionText) {
  try {
    const { buildSelectionEntryItems, resolveEntryAction } = require('./agent-entries');
    const entries = buildSelectionEntryItems({
      selectionText,
      hasPage: true,
      aiConfigured: isAiConfigured(),
      translateAvailable: true,
    });
    const items = [];
    for (const item of entries) {
      const resolved = resolveEntryAction(item.id);
      if (!resolved) continue;
      items.push(menuItem(ENTRY_ICON_BY_ACTION[resolved.action] || 'sparkles', {
        id: item.id,
        label: t(item.labelKey),
        enabled: item.enabled === true,
        click: () => handleAgentEntry(resolved.action, item.selection),
      }));
    }
    return items;
  } catch {
    return [];
  }
}

// A7 地址栏 AI 命令（'?query' / 'ai query'）：打开侧栏并发送查询；空 query 只打开侧栏；不执行导航。
function handleAddressAiCommand(query) {
  if (!agentOpen) toggleAgent(true);
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text) return;
  const instance = ensureAgent();
  if (!instance) return;
  const result = instance.send(text);
  if (result && result.error) {
    // 与 manageAgent('send') 的错误同路径：把错误并入状态快照推给侧栏错误区展示。
    try {
      queueAgentState(mergeDegradeState({ ...instance.snapshot(), error: result.error }, degradeSnapshot()));
    } catch {
      // 忽略推送异常
    }
  }
}

// 退出清理：卸载降级信号、停止采样器、释放 provider 注册表与 Agent 实例。
function disposeAgentHost() {
  detachDegradeSignals();
  try { lagSampler?.dispose?.(); } catch {}
  lagSampler = undefined;
  try { providerRegistry?.disposeAll?.(); } catch {}
  providerRegistry = undefined;
  try { degradeController?.dispose?.(); } catch {}
  degradeController = undefined;
  try { agent?.dispose?.(); } catch {}
}

function toggleTranslation() {
  togglePanel('translation');
  const tab = tabs.get(active);
  if (!panel && tab && !tab.home && !tab.error && tab.view) tab.view.webContents.focus();
}

function toggleReader() {
  const tab = tabs.get(active);
  const page = tab?.view?.webContents;
  if (!page || !canReadPage(tab, page, panel) || tab.readerAvailable === false) return;
  if (tab.readerActive) {
    tab.readerActive = false;
    touchTab(tab);
    page.send('reader:command', { action: 'close' });
    publish();
  } else {
    page.send('reader:command', { action: 'open', options: { dark: nativeTheme.shouldUseDarkColors } });
  }
}

function runAddressCommand(id) {
  switch (id) {
    case 'open-settings': togglePanel('settings', true); break;
    case 'open-bookmarks': togglePanel('bookmarks', true); break;
    case 'open-downloads': togglePanel('downloads', true); break;
    case 'open-history': togglePanel('history', true); break;
    case 'open-passwords': togglePanel('passwords', true); break;
    case 'open-engines': togglePanel('engines', true); break;
    case 'open-ai': togglePanel('ai', true); break;
    case 'toggle-theme': setTheme(nativeTheme.shouldUseDarkColors ? 'light' : 'dark'); break;
    case 'clear-cache': void clearPerformanceCache(); break;
    case 'new-folder': bookmarkCommand('folder'); break;
    case 'sleep-others': {
      for (const entry of tabs.values()) {
        if (entry.id !== active) sleepTab(entry);
      }
      publish();
      break;
    }
    case 'new-tab': createTab(); break;
    case 'toggle-fullscreen': window.setFullScreen(!window.isFullScreen()); break;
  }
}

function runToolsAction(id, value) {
  if (id === 'theme-set') { setTheme(value); return; }
  if (pageControls.act(id)) return;
  switch (id) {
    case 'passwords': togglePanel('passwords', true); break;
    case 'bookmarks': togglePanel('bookmarks', true); break;
    case 'downloads': togglePanel('downloads', true); break;
    case 'history': togglePanel('history', true); break;
    case 'clear-browsing-data': openDataDialog(null); break;
    case 'ai': togglePanel('ai', true); break;
    case 'translation': togglePanel('translation', true); break;
    case 'engines': togglePanel('engines', true); break;
    case 'settings': togglePanel('settings', true); break;
    case 'about': togglePanel('about', true); break;
    case 'find': openFind(); break;
  }
}

function openToolsMenu() {
  if (toolsMenu.isOpen()) return;
  addressSuggestions.close('dismiss');
  const width = window.getContentSize()[0];
  toolsMenu.open({ x: width - 13 - 300, y: chromeTop() - 2 });
}

function openSiteControls(value) {
  const x = Number(value?.x);
  const y = Number(value?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !currentSite()) return;
  addressSuggestions.close('dismiss');
  siteControls.open({ x, y });
}

function recordAdblockRequest({ webContentsId, url }) {
  const tab = [...tabs.values()].find(item => item.view?.webContents.id === webContentsId);
  if (!tab) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!/^https?:$/.test(parsed.protocol)) return;
  touchTab(tab);
  tab.adblockCount++;
  const existing = tab.adblockItems.get(url);
  if (existing) {
    existing.count++;
  } else {
    if (tab.adblockItems.size >= 300) tab.adblockItems.delete(tab.adblockItems.keys().next().value);
    tab.adblockItems.set(url, {
      url,
      host: parsed.hostname || parsed.host,
      path: (parsed.pathname || '/') + parsed.search,
      count: 1,
    });
  }
  scheduleAdblockPublish();
}

// 拦截计数只用于角标展示，合并到 250ms 再发布，避免广告密集页面加载期持续重建全量状态。
function scheduleAdblockPublish() {
  if (adblockPublishTimer) return;
  adblockPublishTimer = setTimeout(() => {
    adblockPublishTimer = undefined;
    publish();
  }, 250);
  adblockPublishTimer.unref?.();
}

function adblockPopupState() {
  const tab = tabs.get(active);
  if (!tab || panel || tab.home || tab.error || !tab.view) return null;
  const url = httpUrl(tab.view.webContents.getURL());
  if (!url || !tab.adblockCount) return null;
  const items = [...tab.adblockItems.values()].sort((left, right) =>
    right.count - left.count || left.host.localeCompare(right.host) || left.path.localeCompare(right.path));
  const adblock = adBlocker?.state();
  const ruleNames = adblock ? [
    ...adblock.rules.filter(rule => rule.enabled).map(rule => rule.name),
    ...(adblock.customUrls.length ? [t('adblock.customCount', { count: adblock.customUrls.length })] : []),
  ] : [];
  return {
    host: URL.parse(url)?.host ?? url,
    url,
    count: tab.adblockCount,
    domainCount: new Set(items.map(item => item.host)).size,
    items: items.slice(0, 120),
    rulesLabel: ruleNames.join(t('common.listSeparator')),
    dark: nativeTheme.shouldUseDarkColors,
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
  };
}

function openAdblockPopup(value) {
  const x = Number(value?.x);
  const y = Number(value?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !adblockPopupState()) return;
  addressSuggestions.close('dismiss');
  adblockPopup.open({ x, y });
}

function updateFullscreenExit() {
  if (!window || window.isDestroyed() || !window.isFullScreen() || !window.isFocused() || htmlFullscreenTab) {
    fullscreenExit?.hide();
    return;
  }
  try {
    const bounds = window.getBounds();
    const cursor = screen.getCursorScreenPoint();
    const insideX = cursor.x >= bounds.x && cursor.x <= bounds.x + bounds.width;
    const atTop = insideX && cursor.y <= bounds.y + 4;
    const nearTop = insideX && cursor.y >= bounds.y && cursor.y <= bounds.y + 72;
    if (atTop || (nearTop && fullscreenExit.isVisible())) fullscreenExit.show(bounds);
    else fullscreenExit.hide();
  } catch {
    fullscreenExit?.hide();
  }
}

function startFullscreenWatch() {
  stopFullscreenWatch();
  fullscreenWatcher = setInterval(updateFullscreenExit, 100);
}

function stopFullscreenWatch() {
  clearInterval(fullscreenWatcher);
  fullscreenWatcher = undefined;
}

function runShortcutAction(matched, input, page) {
  switch (matched.id) {
    case 'delete-data': openDataDialog(null); return true;
    case 'find': openFind(); return true;
    case 'find-next': {
      const tab = tabs.get(active);
      if (!tab?.findOpen) openFind();
      else findInTab(tab.findQuery, matched.shift ? true : !input.shift, true);
      return true;
    }
    case 'new-private-tab': createTab(undefined, true, true); return true;
    case 'restore-tab': restoreTab(); return true;
    case 'focus-address': window.webContents.focus(); send('browser:focus'); return true;
    case 'new-tab': createTab(); return true;
    case 'close-tab': close(active); return true;
    case 'reload': reloadTab(tabs.get(active), false); return true;
    case 'reload-hard': reloadTab(tabs.get(active), true); return true;
    case 'downloads': togglePanel('downloads'); return true;
    case 'settings': togglePanel('settings', true); return true;
    case 'agent': toggleAgent(); return true;
    case 'reader': toggleReader(); return true;
    case 'history': togglePanel('history'); return true;
    case 'bookmark-current': toggleBookmark(tabs.get(active)); return true;
    case 'bookmarks': togglePanel('bookmarks'); return true;
    case 'passwords': togglePanel('passwords'); return true;
    case 'ai': togglePanel('ai'); return true;
    case 'translation': toggleTranslation(); return true;
    case 'engines': togglePanel('engines'); return true;
    case 'bookmark-bar': setBookmarkBarMode(bookmarkBarMode === 'always' ? 'home' : 'always'); return true;
    case 'theme': setTheme(nativeTheme.shouldUseDarkColors ? 'light' : 'dark'); return true;
    case 'tools-menu': openToolsMenu(); return true;
    case 'print': return pageControls.act('print');
    case 'zoom-in': return pageControls.act('zoom-in');
    case 'zoom-out': return pageControls.act('zoom-out');
    case 'zoom-reset': return pageControls.act('zoom-reset');
    case 'fullscreen': return pageControls.act('fullscreen');
    case 'devtools': return pageControls.act('devtools');
    case 'back': {
      if (!(panel || page?.navigationHistory.canGoBack())) return false;
      const tab = tabs.get(active);
      if (tab?.panel) panelBack(tab);
      else page.navigationHistory.goBack();
      return true;
    }
    case 'forward': {
      if (!(panel ? Boolean(tabs.get(active)?.panelForward.length) : page?.navigationHistory.canGoForward())) return false;
      const tab = tabs.get(active);
      if (tab?.panel) panelForward(tab);
      else page.navigationHistory.goForward();
      return true;
    }
    default: return false;
  }
}

function shortcuts(event, input) {
  if (input.type !== 'keyDown') return;
  if (dataWindow || printDialog?.isOpen()) return;
  if (shortcutCapture) return;
  const key = String(input.key || '').toLowerCase();
  if (bookmarkRenaming && key === 'escape') return;
  if (addressSuggestions.handleEscape(event, input)) return;
  const control = input.control || input.meta;
  const page = tabs.get(active)?.view?.webContents;
  const matched = shortcutActionForInput(shortcutSettings, input, isMac);
  if (matched && runShortcutAction(matched, input, page)) {
    event.preventDefault();
    return;
  }
  if (!control && !input.alt && !input.shift && key === 'escape') {
    if (pageControls.state().fullScreen) {
      pageControls.act('exit-fullscreen');
    } else if (panel) togglePanel(panel, false);
    else if (tabs.get(active)?.findOpen) closeFind();
    else if (tabs.get(active)?.readerActive) {
      touchTab(tabs.get(active));
      tabs.get(active).readerActive = false;
      page?.send('reader:command', { action: 'close' });
      publish();
    } else if (page?.isLoading()) page.stop();
    else return;
  } else if (control && !input.alt && (key === 'tab' || (!input.shift && ['pageup', 'pagedown'].includes(key)))) {
    const ids = [...tabs.keys()];
    const direction = input.shift || key === 'pageup' ? -1 : 1;
    select(ids[(ids.indexOf(active) + direction + ids.length) % ids.length]);
  } else if (control && !input.alt && !input.shift && /^[1-9]$/.test(key)) {
    const ids = [...tabs.keys()];
    select(key === '9' ? ids.at(-1) : ids[Number(key) - 1]);
  } else return;
  event.preventDefault();
}

async function openAddressContextMenu(value) {
  const { x, y } = value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const tab = tabs.get(active);
  const pageUrl = httpUrl(value?.pageUrl) || httpUrl(tabAddress(tab)) || '';
  const inputValue = typeof value?.value === 'string' ? value.value.trim().slice(0, 8192) : '';
  const selection = typeof value?.selection === 'string' ? value.selection.trim().slice(0, 4096) : '';
  const fallbackTitle = tab ? computeTabState(tab).title : '';
  const title = ((typeof value?.title === 'string' && value.title.trim()) || fallbackTitle || '').trim().slice(0, 512);
  const engine = value?.engine && typeof value.engine === 'object' ? value.engine : undefined;
  const pasted = (await readClipboardText()).trim().slice(0, 8192);
  const link = pageUrl || httpUrl(inputValue) || '';
  const displayTitle = title || link;
  const items = [];
  if (inputValue || selection) {
    items.push(
      menuItem('scissors', { label: t('menu.cut'), accelerator: 'CommandOrControl+X', role: 'cut', enabled: Boolean(selection) }),
      menuItem('copy', { label: t('menu.copy'), accelerator: 'CommandOrControl+C', role: 'copy', enabled: Boolean(selection) }),
      menuItem('clipboard', { label: t('menu.paste'), accelerator: 'CommandOrControl+V', role: 'paste', enabled: Boolean(pasted) }),
      menuItem('text-cursor-input', { label: t('menu.selectAll'), accelerator: 'CommandOrControl+A', role: 'selectAll', enabled: Boolean(inputValue) }),
      { type: 'separator' },
    );
  }
  if (link) {
    items.push(
      menuItem('link', { label: t('address.contextCopyUrl'), click: () => writeClipboardText(link) }),
      menuItem('copy', { label: t('address.contextCopyTitleUrl'), click: () => writeClipboardText(displayTitle + '\n' + link) }),
      menuItem('text-cursor-input', { label: t('address.contextCopyMarkdown'), click: () => writeClipboardText('[' + displayTitle.replace(/([\[\]])/g, '\\$1') + '](' + link + ')') }),
      { type: 'separator' },
    );
  }
  if (pasted) {
    items.push(
      menuItem('clipboard', { label: t('address.contextPasteGo'), click: () => {
        const target = address(pasted, engine);
        if (target) navigate(tabs.get(active), target);
      } }),
      menuItem('search', { label: t('address.contextPasteSearch'), click: () => {
        const target = searchUrl(pasted, engine);
        if (target) navigate(tabs.get(active), target);
      } }),
    );
  }
  if (selection) {
    items.push(menuItem('search', { label: t('address.contextSearchSelection'), click: () => {
      const target = searchUrl(selection, engine);
      if (target) navigate(tabs.get(active), target);
    } }));
  }
  if (!items.length) return;
  const [width, height] = window.getContentSize();
  Menu.buildFromTemplate(items).popup({
    window,
    x: Math.round(Math.max(0, Math.min(x, width))),
    y: Math.round(Math.max(0, Math.min(y, height))),
  });
}

function openZoomMenu(value) {
  const { x, y } = value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const controls = pageControls.state();
  if (!controls.canZoomIn && !controls.canZoomOut && !controls.canResetZoom) return;
  const [width, height] = window.getContentSize();
  Menu.buildFromTemplate([
    { label: t('toolsmenu.zoomOut'), accelerator: shortcutAccelerator('zoom-out'), registerAccelerator: false, enabled: controls.canZoomOut, click: () => pageControls.act('zoom-out') },
    { label: t('toolsmenu.resetZoom'), accelerator: shortcutAccelerator('zoom-reset'), registerAccelerator: false, enabled: controls.canResetZoom, click: () => pageControls.act('zoom-reset') },
    { label: t('toolsmenu.zoomIn'), accelerator: shortcutAccelerator('zoom-in'), registerAccelerator: false, enabled: controls.canZoomIn, click: () => pageControls.act('zoom-in') },
  ]).popup({ window, x: Math.round(Math.max(0, Math.min(x, width))), y: Math.round(Math.max(0, Math.min(y, height))) });
}

function buildPageMenu(page, params) {
  const incognito = page.session !== profile;
  const { editFlags, frame, hasImageContents, isEditable, linkURL, mediaFlags, mediaType, selectionText, srcURL, x, y } = params;
  const link = httpUrl(linkURL);
  const source = httpUrl(srcURL);
  const selected = selectionText.trim();
  const mediaTypeName = { image: 'image', video: 'video', audio: 'audio' }[mediaType];
  const mediaLabel = mediaTypeName ? t('menu.media.' + mediaTypeName) : '';
  const playable = mediaType === 'video' || mediaType === 'audio';
  const sourceItems = mediaLabel && source ? [
    menuItem('external-link', { label: t('menu.openMediaNewTab', { type: mediaLabel }), click: () => createTab(source, false, incognito) }),
    menuItem('link', { label: t('menu.copyMediaAddress', { type: mediaLabel }), click: () => writeClipboardText(source) }),
    ...(!playable || mediaFlags.canSave ? [
      menuItem('download', { label: t('menu.saveMediaAs', { type: mediaLabel }), click: () => page.downloadURL(source) }),
    ] : []),
  ] : [];
  const history = page.navigationHistory;
  const mediaAction = operation => {
    if (!frame || frame.detached) return;
    const zoom = page.getZoomFactor();
    const hit = frame === page.mainFrame ? [x / zoom, y / zoom] : null;
    const args = [mediaType, srcURL, hit].map(value => JSON.stringify(value)).join(', ');
    void frame.executeJavaScript(`((tag, source, hit) => {
      const pointed = hit && document.elementFromPoint(...hit)?.closest(tag);
      const matches = media => (media.currentSrc || media.src) === source;
      const candidates = Array.from(document.querySelectorAll(tag)).filter(matches);
      const target = pointed && matches(pointed) ? pointed : candidates.length === 1 ? candidates[0] : null;
      if (target) return (${operation})(target);
    })(${args})`, true).catch(() => {});
  };
  const groups = [
    link && [
      menuItem('external-link', { label: t('menu.openLinkNewTab'), click: () => createTab(link, false, incognito) }),
      menuItem('link', { label: t('menu.copyLinkAddress'), click: () => writeClipboardText(link) }),
      menuItem('download', { label: t('menu.saveLinkAs'), click: () => page.downloadURL(link) }),
    ],
    mediaType === 'image' && [
      menuItem('image', { label: t('menu.copyImage'), enabled: hasImageContents, click: () => page.copyImageAt(x, y) }),
      ...sourceItems,
    ],
    playable && [
      menuItem(mediaFlags.isPaused ? 'play' : 'pause', {
        label: t(mediaFlags.isPaused ? 'menu.playMedia' : 'menu.pauseMedia', { type: mediaLabel }),
        enabled: Boolean(frame) && !mediaFlags.inError,
        click: () => mediaAction(media => media.paused ? media.play() : media.pause()),
      }),
      menuItem(mediaFlags.isMuted ? 'volume-2' : 'volume-x', {
        label: mediaFlags.isMuted ? t('menu.unmute') : t('menu.mute'),
        enabled: Boolean(frame) && mediaFlags.hasAudio,
        click: () => mediaAction(media => { media.muted = !media.muted; }),
      }),
      menuItem('repeat', {
        label: t('menu.loop'), type: 'checkbox', checked: mediaFlags.isLooping, enabled: Boolean(frame),
        click: () => mediaAction(media => { media.loop = !media.loop; }),
      }),
      ...sourceItems,
    ],
    isEditable && [
      menuItem('undo-2', { label: t('menu.undo'), accelerator: 'CommandOrControl+Z', role: 'undo', enabled: editFlags.canUndo }),
      menuItem('redo-2', { label: t('menu.redo'), accelerator: process.platform === 'win32' ? 'Ctrl+Y' : 'CommandOrControl+Shift+Z', role: 'redo', enabled: editFlags.canRedo }),
      { type: 'separator' },
      menuItem('scissors', { label: t('menu.cut'), accelerator: 'CommandOrControl+X', role: 'cut', enabled: editFlags.canCut }),
      menuItem('copy', { label: t('menu.copy'), accelerator: 'CommandOrControl+C', role: 'copy', enabled: editFlags.canCopy }),
      menuItem('clipboard', { label: t('menu.paste'), accelerator: 'CommandOrControl+V', role: 'paste', enabled: editFlags.canPaste }),
      menuItem('text-cursor-input', { label: t('menu.selectAll'), accelerator: 'CommandOrControl+A', role: 'selectAll', enabled: editFlags.canSelectAll }),
    ],
    !isEditable && selected && [
      menuItem('copy', { label: t('menu.copySelection'), accelerator: 'CommandOrControl+C', role: 'copy', enabled: editFlags.canCopy }),
      menuItem('search', { label: t('menu.searchSelection'), click: () => createTab('https://www.google.com/search?q=' + encodeURIComponent(selected), false, incognito) }),
    ],
    !isEditable && !selected && !link && !mediaLabel && [
      menuItem('arrow-left', { label: t('menu.back'), accelerator: shortcutAccelerator('back'), enabled: history.canGoBack(), click: () => history.goBack() }),
      menuItem('arrow-right', { label: t('menu.forward'), accelerator: shortcutAccelerator('forward'), enabled: history.canGoForward(), click: () => history.goForward() }),
      menuItem('rotate-cw', { label: t('menu.reload'), accelerator: shortcutAccelerator('reload'), click: () => page.reload() }),
    ],
  ].filter(Boolean);

  const items = groups.flatMap((group, index) => index ? [{ type: 'separator' }, ...group] : group);
  // A7 一等公民入口：右键菜单顶部插入 4 个 AI 入口（ask/summarize/explain/translate），组后接分隔符。
  const entryItems = buildAgentEntryMenuItems(selectionText);
  if (entryItems.length) items.unshift(...entryItems, { type: 'separator' });
  if (items.length) items.push({ type: 'separator' });
  items.push(menuItem('search', { id: 'inspect', label: t('menu.inspect'), click: () => {
    if (page.isDestroyed()) return;
    if (!page.isDevToolsOpened()) page.openDevTools({ mode: 'detach' });
    page.inspectElement(x, y);
  } }));
  return Menu.buildFromTemplate(items);
}

function ensureView(tab) {
  if (tab.view) return tab.view;
  const view = new WebContentsView({
    webPreferences: {
      session: tab.session,
      sandbox: true, preload: tab.incognito ? undefined : path.join(__dirname, '../preload/password.js'),
      ...fontWebPreferences(fontSettings),
      backgroundThrottling: performanceSettings.backgroundThrottling,
    },
  });
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1d2320' : '#f5f4ee');
  tab.view = view;
  window.contentView.addChildView(view);
  const page = view.webContents;
  pageControls.observe(page);
  page.on('dom-ready', () => {
    agentEvents.publish(AGENT_EVENTS.DOM_READY, { tabId: tab.id, url: httpUrl(page.getURL()) || '', incognito: tab.incognito });
    void applyFontSettingsToPage(page);
    void page.insertCSS([
      'html::-webkit-scrollbar, body::-webkit-scrollbar { width: 8px !important; height: 8px !important; }',
      'html::-webkit-scrollbar-track, body::-webkit-scrollbar-track { background: transparent; }',
      'html::-webkit-scrollbar-thumb, body::-webkit-scrollbar-thumb { background: rgba(128, 128, 128, .42); border-radius: 4px; }',
      'html::-webkit-scrollbar-thumb:hover, body::-webkit-scrollbar-thumb:hover { background: rgba(128, 128, 128, .62); }',
      'html::-webkit-scrollbar-corner, body::-webkit-scrollbar-corner { background: transparent; }',
    ].join('\n')).catch(() => {});
  });
  if (!tab.incognito) trackIconRedirects(page, (sources, target) => {
    const associated = associateBookmarkIcons(bookmarks, sources, target);
    if (associated !== bookmarks) saveBookmarks(withCachedIcons(associated), bookmarkMessage);
  });
  page.on('context-menu', (_event, params) => {
    buildPageMenu(page, params).popup({ window, frame: params.frame ?? undefined });
  });
  // A4 事件上游：控制台消息摘要（兼容 Electron 新旧回调签名；无订阅者时不分配 payload、不激活总线）。
  page.on('console-message', (...args) => {
    try {
      if (!agentEvents.subscriberCount()) return;
      const payload = consoleEventPayload(args, tab.id, httpUrl(page.getURL()) || '');
      if (payload) agentEvents.publish(AGENT_EVENTS.CONSOLE_MESSAGE, payload);
    } catch {
      // 发布异常不影响页面主流程
    }
  });
  page.on('enter-html-full-screen', () => {
    if (tab.view?.webContents !== page) return;
    htmlFullscreenTab = tab;
    if (!window.isFullScreen()) window.setFullScreen(true);
    addressSuggestions?.close('dismiss');
    findPopup?.hide();
    layout();
    publish();
  });
  page.on('leave-html-full-screen', () => {
    if (htmlFullscreenTab === tab) htmlFullscreenTab = null;
    layout();
    publish();
  });
  let documentPipPending = false;
  page.setWindowOpenHandler(details => {
    documentPipPending = false;
    if (isDocumentPictureInPictureRequest(details)) {
      documentPipPending = true;
      return { action: 'allow' };
    }
    const target = httpUrl(details.url);
    if (target) createTab(target, details.disposition !== 'background-tab', tab.incognito);
    return { action: 'deny' };
  });
  // Electron 尚无原生 Document PiP 承载：阻止内部监听逻辑拒绝该请求，改为由独立置顶窗口托管子 WebContents。
  page.prependListener('-add-new-contents', (event, contents, disposition) => {
    if (!documentPipPending) return;
    documentPipPending = false;
    if (disposition !== 'other' || !contents) return;
    event.preventDefault = () => {};
    openDocumentPictureInPicture({ opener: page, contents });
  });
  page.on('will-navigate', (event, url) => {
    if (!httpUrl(url) && !internalPage(url)) {
      event.preventDefault();
      return;
    }
    const upgraded = httpUrl(url) ? security?.upgradeUrl(url) : '';
    if (upgraded) {
      event.preventDefault();
      navigate(tab, url);
    }
  });
  page.on('will-redirect', (event, url) => { if (!httpUrl(url) && !internalPage(url)) event.preventDefault(); });
  page.on('before-input-event', shortcuts);
  page.on('found-in-page', (_event, result) => {
    if (!tab.findOpen || !tab.findQuery) return;
    tab.findResult = { activeMatchOrdinal: result.matches ? result.activeMatchOrdinal : 0, matches: result.matches };
    if (tab.id === active) schedulePublish();
  });
  page.on('did-start-loading', () => {
    touchTab(tab);
    schedulePublish();
  });
  page.on('did-stop-loading', () => {
    touchTab(tab);
    tab.skipVisitUrl = null;
    tab.pendingUrl = '';
    if (!tab.hasContent && !httpUrl(page.getURL())) tab.home = true;
    layout();
    schedulePublish();
  });
  page.on('did-start-navigation', (_event, target, sameDocument, mainFrame) => {
    if (!mainFrame || sameDocument) return;
    touchTab(tab);
    tab.readerActive = false;
    tab.readerAvailable = undefined;
    tab.adblockCount = 0;
    tab.adblockItems.clear();
    tab.findResult = { activeMatchOrdinal: 0, matches: 0 };
    tab.pendingUrl = httpUrl(target) || '';
    schedulePublish();
    agentEvents.publish(AGENT_EVENTS.NAVIGATION_START, { tabId: tab.id, url: tab.pendingUrl, incognito: tab.incognito });
  });
  page.on('did-redirect-navigation', (_event, target, _sameDocument, mainFrame) => {
    if (!mainFrame) return;
    touchTab(tab);
    tab.pendingUrl = httpUrl(target) || '';
    schedulePublish();
  });
  page.on('did-navigate', (_event, target) => {
    touchTab(tab);
    tab.httpsOriginal = '';
    tab.readerActive = false;
    tab.readerAvailable = undefined;
    updateTabLocation(tab, target, internalPage);
    if (tab.id === active) panel = tab.panel;
    tab.hasContent = true;
    tab.pendingUrl = '';
    tab.iconSources = undefined;
    if (tab.iconTimer) {
      clearTimeout(tab.iconTimer);
      tab.iconTimer = undefined;
    }
    tab.iconCached = false;
    const origin = URL.parse(httpUrl(target))?.origin;
    tab.favicon = undefined;
    if (origin && !tab.incognito) {
      try {
        tab.favicon = browsingHistory?.icon(origin, nativeTheme.shouldUseDarkColors);
      } catch {
        historyMessage = t('history.error.iconRead');
      }
      tab.favicon ??= bookmarks.find(item => item.favicon && item.url === target)?.favicon
        ?? bookmarks.find(item => item.favicon && bookmarkIconOrigins(item.url, item.iconUrl).includes(origin))?.favicon;
      tab.iconCached = Boolean(tab.favicon);
    }
    if (tab.skipVisitUrl === target) tab.visitId = null;
    else recordVisit(tab, target);
    tab.skipVisitUrl = null;
    layout();
    schedulePublish();
  });
  page.on('did-navigate-in-page', (_event, target, mainFrame) => {
    if (!mainFrame) return;
    touchTab(tab);
    if (tab.readerActive) {
      tab.readerActive = false;
      tab.readerAvailable = undefined;
      page.send('reader:command', { action: 'close' });
    }
    recordVisit(tab, target);
    updateVisitTitle(tab, page.getTitle());
    schedulePublish();
    agentEvents.publish(AGENT_EVENTS.NAVIGATION_FINISH, {
      tabId: tab.id, url: httpUrl(target) || '', inPage: true, incognito: tab.incognito,
    });
  });
  page.on('page-title-updated', (_event, title) => {
    touchTab(tab);
    updateVisitTitle(tab, title);
    schedulePublish();
    agentEvents.publish(AGENT_EVENTS.TITLE_UPDATE, { tabId: tab.id, title: typeof title === 'string' ? title : '' });
  });
  page.ipc.on('page:icons', async (event, sources, dark, alternate) => {
    if (event.senderFrame !== page.mainFrame || dark !== nativeTheme.shouldUseDarkColors) return;
    const selection = { dark, sources };
    tab.iconSources = selection;
    void refreshPageIcon(tab, sources);
    if (!alternate.length || !tab.visitId) return;
    const origin = URL.parse(page.getURL())?.origin;
    if (!origin || tab.error) return;
    if (!bookmarks.some(item => item.url && bookmarkIconOrigins(item.url, item.iconUrl).includes(origin))) return;
    const favicon = await iconLoader.loadAlternate(alternate);
    if (!favicon || tab.iconSources !== selection || page.isDestroyed() || tab.error) return;
    try {
      browsingHistory.saveIcon(origin, favicon, tab.visitId, !dark);
      scheduleTopSitesRefresh();
    } catch {
      historyMessage = t('history.error.iconCache');
    }
  });
  page.on('did-finish-load', () => {
    touchTab(tab);
    if (tab.findOpen && tab.findQuery) page.findInPage(tab.findQuery, { forward: true, findNext: true });
    updateVisitTitle(tab, page.getTitle());
    schedulePublish();
    if (!tab.iconRequest) void refreshPageIcon(tab, tab.iconSources?.sources ?? []);
    agentEvents.publish(AGENT_EVENTS.NAVIGATION_FINISH, {
      tabId: tab.id, url: httpUrl(page.getURL()) || '', title: page.getTitle(), incognito: tab.incognito,
    });
  });
  page.on('page-favicon-updated', (_event, sources) => {
    if (sources.length && !tab.iconSources?.sources.length) void refreshPageIcon(tab, sources);
  });
  page.on('destroyed', () => {
    if (htmlFullscreenTab === tab) htmlFullscreenTab = null;
    closeDocumentPictureInPicture(page);
    // 休眠时会主动销毁旧视图，忽略其销毁事件，避免影响随后重建的新视图。
    if (tab.view?.webContents !== page) return;
    tab.iconRequest = undefined;
    if (tab.iconTimer) {
      clearTimeout(tab.iconTimer);
      tab.iconTimer = undefined;
    }
  });
  function showLoadError(target) {
    if (tab.sleeping || tab.view?.webContents !== page) return;
    touchTab(tab);
    tab.pendingUrl = '';
    tab.iconRequest = undefined;
    if (tab.iconTimer) {
      clearTimeout(tab.iconTimer);
      tab.iconTimer = undefined;
    }
    tab.iconCached = false;
    tab.favicon = undefined;
    tab.readerActive = false;
    tab.readerAvailable = undefined;
    tab.error = target;
    layout();
    publish();
  }
  page.on('did-fail-load', (_event, code, _description, target, mainFrame) => {
    if (!mainFrame || code === -3) return;
    if (fallbackHttpsLoad(tab, target)) return;
    showLoadError(target);
  });
  page.on('render-process-gone', () => {
    showLoadError(page.getURL() || t('error.rendererGone'));
  });

  return view;
}

function createTab(url, foreground = true, incognito = Boolean(url && tabs.get(active)?.incognito)) {
  const internal = Boolean(url && /^petrel:/i.test(url));
  const upgraded = url && !internal ? security?.upgradeUrl(url) ?? '' : '';
  const target = upgraded || url;
  const id = ++nextId;
  const tab = {
    id, view: null, incognito, session: incognito ? privateSessions.acquire() : profile, home: !target, hasContent: false,
    error: '', pendingUrl: httpUrl(target) || '', httpsOriginal: upgraded ? url : '', findOpen: false, findQuery: '',
    sleeping: false, sleepUrl: '', sleepTitle: '', sleepMemoryMB: 0, lastActiveAt: Date.now(),
    panelHistory: [], panelForward: [],
    findResult: { activeMatchOrdinal: 0, matches: 0 }, readerActive: false, readerAvailable: undefined,
    adblockCount: 0, adblockItems: new Map(),
  };
  tabs.set(id, tab);
  agentEvents.publish(AGENT_EVENTS.TAB_CREATE, { tabId: id, url: target || '', incognito });
  if (url && !internal) ensureView(tab);
  if (foreground) select(id);
  if (url) {
    if (internal) {
      navigate(tab, url);
      return tab;
    }
    layout();
    tab.view.webContents.loadURL(target).catch(() => {});
    publish();
  }
  return tab;
}

function handleReaderEvent(event, payload) {
  if (!payload || typeof payload !== 'object') return;
  const tab = [...tabs.values()].find(item => item.view?.webContents === event.sender);
  if (!tab || event.senderFrame !== event.sender.mainFrame) return;
  touchTab(tab);
  if (payload.action === 'opened') {
    tab.readerActive = payload.active === true;
    if (tab.readerActive) tab.readerAvailable = true;
    else if (payload.reason === 'empty') tab.readerAvailable = false;
  } else if (payload.action === 'closed') {
    tab.readerActive = false;
  } else if (payload.action === 'available') {
    if (!tab.readerActive) tab.readerAvailable = payload.available === true;
  } else {
    return;
  }
  publish();
}

function handle(event, action, value) {
  if (action === 'dismiss-data-dialog' && trustDataDialog(event)) return dataWindow.close();
  if (action === 'dismiss-print-dialog' && printDialog?.trust(event)) return printDialog.close();
  if (!trustShell(event)) return;
  if (pageControls.act(action)) return;
  const tab = tabs.get(active);
  const page = tab?.view?.webContents;
  switch (action) {
    case 'site-data': {
      const origin = currentSite();
      if (origin) openDataDialog(origin);
      break;
    }
    case 'address-context-menu': openAddressContextMenu(value); break;
    case 'zoom-menu': openZoomMenu(value); break;
    case 'ready':
      publishFull();
      showMainWindow();
      break;
    case 'theme-set': setTheme(value); break;
    case 'language-set': setLanguage(value); break;
    case 'font-set': setFontSettings(value); break;
    case 'ui-set': setUiSettings(value); break;
    case 'tab-bar-width': setTabBarWidth(value); break;
    case 'shortcut-capture': shortcutCapture = value === true; break;
    case 'shortcut-set':
      shortcutCapture = false;
      if (value && typeof value === 'object') setShortcut(value.id, value.accelerator);
      break;
    case 'shortcut-reset':
      shortcutCapture = false;
      if (typeof value === 'string') resetShortcut(value);
      break;
    case 'shortcut-reset-all':
      shortcutCapture = false;
      resetAllShortcuts();
      break;
    case 'performance-set': setPerformanceSettings(value); break;
    case 'performance-refresh': if (panel === 'settings') void refreshPerformanceCache(); break;
    case 'performance-clear-cache': if (panel === 'settings') void clearPerformanceCache(); break;
    case 'security-set': security?.update(value); break;
    case 'security-reset': security?.reset(); break;
    case 'security-refresh':
      if (panel === 'settings') void security?.refreshEncryption().then(() => publish());
      break;
    case 'security-clear-data':
      if (panel === 'settings') openDataDialog(null);
      break;
    case 'performance-relaunch':
      if (performanceSettings.hardwareAcceleration !== hardwareAccelerationAtLaunch) {
        app.relaunch();
        app.quit();
      }
      break;
    case 'new': createTab(); break;
    case 'close': close(value); break;
    case 'select': select(value); break;
    case 'find': findInTab(value?.query, value?.forward !== false, value?.next === true); break;
    case 'find-close': closeFind(); break;
    case 'tab-context-menu': showTabContextMenu(value); break;
    case 'bookmark-context-menu': showBookmarkContextMenu(value); break;
    case 'site-controls': openSiteControls(value); break;
    case 'adblock-popup': openAdblockPopup(value); break;
    case 'adblock-toggle': {
      const enabled = value === true;
      if (!enabled) {
        for (const item of tabs.values()) {
          item.adblockCount = 0;
          item.adblockItems.clear();
          touchTab(item);
        }
      }
      adBlocker?.setEnabled(enabled);
      publish();
      break;
    }
    case 'adblock-rule-toggle':
      if (value && typeof value.id === 'string') adBlocker?.setRule(value.id, value.enabled === true);
      break;
    case 'adblock-custom-urls':
      adBlocker?.setCustomUrls(value);
      break;
    case 'adblock-update':
      adBlocker?.updateNow();
      break;
    case 'bookmark-rename-end': bookmarkRenaming = false; break;
    case 'bookmark-rename': bookmarkRenaming = false; renameBookmark(value); break;
    case 'bookmark-open-new':
      if (bookmarks.some(item => item.url === value)) createTab(value, false);
      break;
    case 'navigate': {
      const input = typeof value === 'string' ? value : value?.input;
      if (!tab || typeof input !== 'string' || !input.trim()) break;
      // A7 地址栏 AI 命令（'?query' / 'ai query'）：仅用户地址栏导航路径生效，不拦截 agentBrowser 工具导航。
      const aiCommand = require('./agent-entries').parseAddressAiCommand(input);
      if (aiCommand.matched) {
        handleAddressAiCommand(aiCommand.query);
        break;
      }
      const trimmedInput = input.trim();
      if (trimmedInput.startsWith('>')) {
        const command = matchAddressCommands(trimmedInput.slice(1), t)[0];
        if (command) {
          runAddressCommand(command.id);
          break;
        }
      }
      const engine = value?.engine;
      const loaded = navigate(tab, address(input, engine));
      if (engine === '豆包' || (engine && typeof engine === 'object' && engine.id === 'doubao')) {
        const target = tab.view?.webContents;
        if (target) void loaded.then(() => sendDoubao(target, input.trim())).catch(() => {});
      }
      break;
    }
    case 'back': {
      const tab = tabs.get(active);
      if (tab?.panel) panelBack(tab);
      else if (page?.navigationHistory.canGoBack()) page.navigationHistory.goBack();
      break;
    }
    case 'forward': {
      const tab = tabs.get(active);
      if (tab?.panel) panelForward(tab);
      else if (page?.navigationHistory.canGoForward()) page.navigationHistory.goForward();
      break;
    }
    case 'reload':
      if (page?.isLoading()) page.stop();
      else if (tab?.error) navigate(tab, httpUrl(tab.error));
      else if (tab && !tab.home) page.reload();
      break;
    case 'downloads': togglePanel('downloads'); break;
    case 'bookmarks': togglePanel('bookmarks'); break;
    case 'passwords': togglePanel('passwords'); break;
    case 'password-import':
      if (passwords && panel === 'passwords') void importPasswordsFromFile();
      break;
    case 'password-export':
      if (passwords && panel === 'passwords') void exportPasswords();
      break;
    case 'history': togglePanel('history'); break;
    case 'bookmark-bar-mode': if (typeof value === 'string') setBookmarkBarMode(value); break;
    case 'default-browser-set': void requestDefaultBrowser(); break;
    case 'ai': togglePanel('ai'); break;
    case 'agent-toggle': toggleAgent(typeof value === 'boolean' ? value : undefined); break;
    case 'agent-width': setAgentWidth(value); break;
    case 'agent-position': setAgentPosition(value); break;
    case 'translation': toggleTranslation(); break;
    case 'settings': togglePanel('settings'); break;
    case 'open-settings': togglePanel('settings', true); break;
    case 'engines': togglePanel('engines'); break;
    case 'tools': openToolsMenu(); break;
    case 'bookmark-manage': togglePanel('bookmarks', true); break;
    case 'password-accept':
    case 'password-dismiss': {
      const offer = passwordOffer;
      clearOffer();
      layout();
      publish();
      if (offer && action === 'password-accept') {
        passwords.save(offer).then(() => {
          passwordStatus = 'saved';
          passwordMessage = '';
          publish();
        }).catch(() => {
          passwordStatus = 'saveFailed';
          if (panel !== 'passwords') togglePanel('passwords');
          else publish();
        });
      }
      break;
    }
    case 'bookmark-import':
    case 'bookmark-export':
      void exchangeBookmarks(action);
      break;
    case 'bookmark-sync-icons':
      void syncBookmarkFavicons();
      break;
    case 'bookmark-check-links':
      void checkBookmarkUrls();
      break;
    case 'bookmark-clear-invalid': {
      if (bookmarkLinkCheck.checking) break;
      const selected = new Set(Array.isArray(value?.keys) ? value.keys : []);
      const keys = invalidBookmarkKeys(bookmarks, bookmarkLinkCheck.results).filter(key => selected.has(key));
      if (!keys.length) break;
      const next = updateBookmarks(bookmarks, 'bookmark-delete-many', { keys }, httpUrl);
      saveBookmarks(next, t('bookmark.status.invalidCleared', { count: keys.length }));
      break;
    }
    case 'bookmark-toggle': toggleBookmark(tab, value); break;
    case 'reader-toggle': toggleReader(); break;
    case 'copy-address': {
      const address = tab ? tabAddress(tab) || tab.view?.webContents.getURL() || '' : '';
      if (address) writeClipboardText(address);
      break;
    }
    case 'bookmark-folder-menu':
      showBookmarkPopup(value);
      break;
    case 'bookmark-drag-end':
      if (bookmarkPopup && !bookmarkPopup.isDestroyed() && bookmarkPopupDrag) bookmarkPopup.close();
      bookmarkPopupDrag = false;
      break;
    case 'bookmark-reorder': reorderBookmark(value); break;
    case 'bookmark-open':
      if (bookmarks.some(item => item.url === value)) navigate(tab, value);
      break;
    case 'bookmark-folder-add':
    case 'bookmark-edit':
    case 'bookmark-move':
    case 'bookmark-delete-many': {
      try {
        const next = updateBookmarks(bookmarks, action, value, httpUrl);
        saveBookmarks(action === 'bookmark-edit' ? withCachedIcons(next) : next);
      } catch (error) {
        bookmarkMessage = error.message;
        publish();
      }
      break;
    }
    case 'cancel': downloads.get(value)?.cancel?.(); break;
    case 'download-pause': downloads.get(value)?.pause?.(); break;
    case 'download-resume': downloads.get(value)?.resume?.(); break;
    case 'downloads-sync': sendDownloads(true); break;
    case 'downloads-clear': {
      for (const [id, entry] of downloads) {
        if (entry.row.state !== 'active' && entry.row.state !== 'paused') downloads.delete(id);
      }
      downloads.save();
      sendDownloads();
      break;
    }
    case 'download-remove': {
      const entry = downloads.get(value);
      if (!entry) break;
      entry.cancel?.();
      downloads.delete(value);
      downloads.save();
      sendDownloads();
      break;
    }
    case 'download-copy-link': {
      const row = downloads.get(value)?.row;
      if (row?.url) writeClipboardText(row.url);
      break;
    }
    case 'download-open': {
      const row = downloads.get(value)?.row;
      if (row?.state !== 'completed' || !row.path) break;
      if (!fs.existsSync(row.path)) {
        row.missing = true;
        sendDownloads();
        break;
      }
      void shell.openPath(row.path);
      break;
    }
    case 'reveal': {
      const row = downloads.get(value)?.row;
      if (row?.state !== 'completed' || !row.path) break;
      if (!fs.existsSync(row.path)) {
        row.missing = true;
        sendDownloads();
        break;
      }
      shell.showItemInFolder(row.path);
      break;
    }
  }
}

function buildApplicationMenu() {
  return Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]);
}

function schedulePrewarm() {
  const steps = [
    [300, () => addressSuggestions?.prewarm()],
    [550, () => toolsMenu?.prewarm()],
    [700, () => tabMenu?.prewarm()],
    [850, () => bookmarkMenu?.prewarm()],
    [950, () => bookmarkQuick?.prewarm()],
    [800, () => siteControls?.prewarm()],
    [1050, () => fullscreenExit?.prewarm()],
    [1300, () => adblockPopup?.prewarm()],
    [1550, () => findPopup?.prewarm()],
  ];
  for (const [delay, run] of steps) {
    const timer = setTimeout(() => {
      const index = prewarmTimers.indexOf(timer);
      if (index >= 0) prewarmTimers.splice(index, 1);
      if (!window || window.isDestroyed()) return;
      run();
    }, delay);
    timer.unref?.();
    prewarmTimers.push(timer);
  }
}

function showMainWindow() {
  if (windowShown || !window || window.isDestroyed()) return;
  windowShown = true;
  if (showFallbackTimer) {
    clearTimeout(showFallbackTimer);
    showFallbackTimer = undefined;
  }
  window.maximize();
  window.show();
  void refreshDefaultBrowser();
  const hydrate = setTimeout(() => {
    const index = prewarmTimers.indexOf(hydrate);
    if (index >= 0) prewarmTimers.splice(index, 1);
    hydrateBookmarkIcons();
  }, 400);
  hydrate.unref?.();
  prewarmTimers.push(hydrate);
  schedulePrewarm();
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  // 先异步探测 safeStorage 可用性（Electron 已弃用同步 isEncryptionAvailable），再创建窗口与注册 IPC。
  await probeSafeStorage();
  if (process.platform === 'win32') app.setAppUserModelId('com.petrel.browser');
  if (isMac) Menu.setApplicationMenu(buildApplicationMenu());
  i18n.initLanguage(app.getPath('userData'), app.getLocale());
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
  const savedDownloads = loadDownloadSettings(path.join(app.getPath('userData'), 'download-settings.json'));
  downloadSettings = savedDownloads.settings;
  downloadSettingsMessage = savedDownloads.message;
  defaultBrowserService = createDefaultBrowser({
    execPath: process.execPath,
    appPath: app.isPackaged ? null : app.getAppPath(),
    development: !app.isPackaged && process.argv.includes('--dev'),
    // 未打包运行时只读检测，避免开发态把系统注册表写成 electron.exe + 源码目录。
    readonly: !app.isPackaged,
    openSettings: uri => shell.openExternal(uri),
  });
  loadBookmarks();
  loadAria2Path();
  try {
    const savedWidth = Number(fs.readFileSync(path.join(app.getPath('userData'), 'agent-width'), 'utf8'));
    if (Number.isFinite(savedWidth)) agentWidth = Math.min(Math.max(Math.round(savedWidth), agentMinWidth), agentMaxWidth);
  } catch {
    // 没有保存过侧栏宽度时使用默认值。
  }
  try {
    const savedPosition = fs.readFileSync(path.join(app.getPath('userData'), 'agent-position'), 'utf8').trim();
    if (savedPosition === 'left' || savedPosition === 'right') agentPosition = savedPosition;
  } catch {
    // 没有保存过侧栏位置时默认停靠右侧。
  }
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    browsingHistory = openHistory(path.join(app.getPath('userData'), 'history.sqlite'));
  } catch {
    historyMessage = t('history.error.unavailable');
  }
  try {
    const savedMode = fs.readFileSync(path.join(app.getPath('userData'), 'bookmark-bar-mode'), 'utf8').trim();
    if (['home', 'always', 'never'].includes(savedMode)) bookmarkBarMode = savedMode;
  } catch (error) {
    if (error.code !== 'ENOENT') bookmarkMessage = t('bookmark.error.readBarMode');
  }
  profile = session.fromPartition('persist:petrel');
  registerInternalProtocol(profile, internalPage);
  iconDark = nativeTheme.shouldUseDarkColors;
  iconLoader = createIconLoader(profile, httpUrl);
  profile.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, '../preload/icon.js'), matches: ['http://*/*', 'https://*/*'] });
  profile.registerPreloadScript({
    type: 'frame',
    filePath: path.join(__dirname, '../preload/x.js'),
    matches: ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*'],
  });
  profile.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, '../preload/translation.js'), matches: ['http://*/*', 'https://*/*'] });
  profile.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, '../preload/reader.js'), matches: ['http://*/*', 'https://*/*'] });
  applyPagePermissionPolicy(profile);
  adBlocker = createAdBlock({
    cacheFile: path.join(app.getPath('userData'), 'adblock-engine.bin'),
    settingsFile: path.join(app.getPath('userData'), 'adblock-settings.json'),
    onRequest: recordAdblockRequest,
    onChange: () => publish(),
  });
  adBlocker.init(profile);
  ipcMain.on('adblock:page-enabled', event => {
    event.returnValue = Boolean(adBlocker?.state().enabled);
  });
  security = createSecurity({
    settingsFile: path.join(app.getPath('userData'), 'security-settings.json'),
    onChange: () => {
      if (!security?.settings().passwordSavePrompt && passwordOffer) {
        clearOffer();
        layout();
      }
      publish();
    },
  });
  security.attachSession(profile);
  void security.refreshEncryption().then(() => publish());
  window = new BrowserWindow({
    title: 'Petrel', width: 1200, height: 800, minWidth: 680, minHeight: 470, show: false,
    icon: windowIcon,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d2320' : '#f5f4ee', titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 15 } }
      : { titleBarOverlay: titleBarOverlay() }),
    webPreferences: { preload: path.join(__dirname, '../preload/shell.js'), sandbox: true },
  });
  window.once('ready-to-show', () => {
    showFallbackTimer = setTimeout(showMainWindow, 1500);
    showFallbackTimer.unref?.();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const devServer = !app.isPackaged && process.env.VITE_DEV_SERVER_URL;
  // 独立窗口的地址统一附带主题、语言与界面字体参数，渲染端首帧即可正确显示。
  const popupAppearance = () => ({
    theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    language: i18n.getLanguage(),
    ui: uiAppearanceSnapshot(),
  });
  popupRendererUrl = file => () => {
    const href = devServer ? new URL('/' + file, devServer).href
      : pathToFileURL(path.join(__dirname, '../../dist/renderer', file)).href;
    return popupBootstrapUrl(href, popupAppearance());
  };
  addressSuggestions = createAddressSuggestions({
    owner: window,
    getHistory: () => browsingHistory,
    getBookmarks: () => bookmarks,
    getTabs: () => [...tabs.values()].map(tab => {
      const state = computeTabState(tab);
      return { id: state.id, title: state.title, url: state.url };
    }),
    internalPages,
    resolveAddress: address,
    searchAddress: searchUrl,
    navigate: url => navigate(tabs.get(active), url),
    selectTab: id => { if (tabs.has(id)) select(id); },
    onCommand: id => runAddressCommand(id),
    getLanguage: () => i18n.getLanguage(),
    getUi: uiAppearanceSnapshot,
    rendererUrl: popupRendererUrl('address-suggestions.html'),
  });
  pageControls = createPageControls({
    window,
    getPage: () => {
      const tab = tabs.get(active);
      return tab && !panel && !tab.home && !tab.error ? tab.view?.webContents ?? null : null;
    },
    publish,
    onPrint: () => { openPrintDialog(); },
  });
  printDialog = createPrintDialog({
    owner: window,
    icon: windowIcon,
    rendererUrl: params => printDialogUrl(params),
    t,
  });
  toolsMenu = createToolsMenu({
    owner: window,
    rendererUrl: popupRendererUrl('tools-menu.html'),
    getState: () => ({
      ...pageControls.state(),
      canFind: Boolean(!panel && tabs.get(active) && !tabs.get(active).home && !tabs.get(active).error),
      dark: nativeTheme.shouldUseDarkColors,
      themeMode: nativeTheme.themeSource,
      language: i18n.getLanguage(),
      ui: uiAppearanceSnapshot(),
      shortcuts: shortcutAccelerators(),
    }),
    onAction: runToolsAction,
    onOpenChange: open => {
      toolsOpen = open;
      publish();
    },
  });
  tabMenu = createTabMenu({
    owner: window,
    rendererUrl: popupRendererUrl('tab-menu.html'),
    getState: tabMenuState,
    onAction: runTabMenuAction,
  });
  bookmarkMenu = createBookmarkMenu({
    owner: window,
    rendererUrl: popupRendererUrl('bookmark-menu.html'),
    getState: bookmarkMenuState,
    onAction: runBookmarkMenuAction,
  });
  bookmarkQuick = createBookmarkQuick({
    owner: window,
    rendererUrl: popupRendererUrl('bookmark-quick.html'),
    getState: bookmarkQuickState,
    onSave: saveBookmarkQuick,
    onRemove: removeBookmarkQuick,
  });
  aboutUpdater = createUpdater({ onChange: () => publish(), aria2Command });
  aboutUpdater.start();
  // P3 / PF7：Agent 实例改为按需创建（见 ensureAgent）；启动路径不再 require('./agent') 或创建实例。
  siteControls = createSiteControls({
    owner: window,
    rendererUrl: popupRendererUrl('site-controls.html'),
    getState: () => {
      const origin = currentSite();
      const dark = nativeTheme.shouldUseDarkColors;
      const language = i18n.getLanguage();
      const ui = uiAppearanceSnapshot();
      const controls = pageControls.state();
      const zoom = {
        zoomFactor: controls.zoomFactor, canZoomIn: controls.canZoomIn,
        canZoomOut: controls.canZoomOut, canResetZoom: controls.canResetZoom,
      };
      if (!origin) return { origin: '', host: '', secure: true, ...zoom, dark, language, ui };
      try {
        const parsed = new URL(origin);
        return { origin, host: parsed.host, secure: parsed.protocol === 'https:', ...zoom, dark, language, ui };
      } catch {
        return { origin, host: origin, secure: false, ...zoom, dark, language, ui };
      }
    },
    onAction: action => {
      if (action === 'site-data') {
        const origin = currentSite();
        if (origin) openDataDialog(origin);
        return;
      }
      if (['zoom-in', 'zoom-out', 'zoom-reset'].includes(action)) pageControls.act(action);
    },
  });
  adblockPopup = createAdblockPopup({
    owner: window,
    rendererUrl: popupRendererUrl('adblock-popup.html'),
    getState: adblockPopupState,
  });
  findPopup = createFindPopup({
    owner: window,
    rendererUrl: popupRendererUrl('find-popup.html'),
    getState: findPopupState,
    getTop: findPopupTop,
    onFind: value => findInTab(value?.query, value?.forward !== false, value?.next === true),
    onClose: () => closeFind(),
    handleInput: shortcuts,
  });
  fullscreenExit = createFullscreenExit({
    owner: window,
    rendererUrl: popupRendererUrl('fullscreen-exit.html'),
  });
  nativeTheme.on('updated', applyTheme);
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('before-input-event', shortcuts);
  window.on('enter-full-screen', () => {
    addressSuggestions.close('dismiss');
    layout();
    startFullscreenWatch();
    const tab = tabs.get(active);
    if (tab && !panel && !tab.home && !tab.error && tab.view) tab.view.webContents.focus();
  });
  window.on('leave-full-screen', () => {
    htmlFullscreenTab = null;
    stopFullscreenWatch();
    fullscreenExit?.hide();
    layout();
  });
  window.on('resize', () => {
    if (resizeTimer) return;
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      if (!window || window.isDestroyed()) return;
      layout();
      window.webContents.send('browser:resize', window.getContentSize()[0]);
    }, 16);
  });
  window.on('focus', syncDefaultBrowser);
  window.on('focus', () => agentEvents.publish(AGENT_EVENTS.WINDOW_FOCUS, { focused: true }));
  window.on('blur', () => agentEvents.publish(AGENT_EVENTS.WINDOW_FOCUS, { focused: false }));
  window.on('closed', () => {
    closeAllDocumentPictureInPicture();
    stopFullscreenWatch();
    stopPerformanceMonitor();
    // A4/P4：卸载降级信号并停止采集。
    deactivateAgentHost();
    agentEvents.dispose();
    if (sleepScanTimer) {
      clearInterval(sleepScanTimer);
      sleepScanTimer = 0;
    }
    if (publishTimer) clearTimeout(publishTimer);
    if (topSitesTimer) clearTimeout(topSitesTimer);
    if (resizeTimer) clearTimeout(resizeTimer);
    if (agentWidthTimer) clearTimeout(agentWidthTimer);
    if (tabBarWidthTimer) clearTimeout(tabBarWidthTimer);
    agent?.flush?.();
    if (prewarmTimers.length) for (const timer of prewarmTimers) clearTimeout(timer);
    prewarmTimers.length = 0;
    nativeTheme.off('updated', applyTheme);
    for (const tab of tabs.values()) disposeTab(tab);
    tabs.clear();
  });
  downloads = createDownloads({
    dialog, window, session: profile, downloadsPath: app.getPath('downloads'),
    file: path.join(app.getPath('userData'), 'downloads.json'),
    aria2Command,
    downloadOptions: () => ({
      directory: downloadSettings.directory || app.getPath('downloads'),
      ask: downloadSettings.ask,
    }),
    publish: rows => send('browser:downloads', rows),
    // A4 事件上游：下载开始/结束摘要（无订阅者时 publishDownloadEvent 直接返回）。
    onStart: row => publishDownloadEvent(AGENT_EVENTS.DOWNLOAD_START, row),
    onDone: row => publishDownloadEvent(AGENT_EVENTS.DOWNLOAD_DONE, row),
  });
  if (sleepScanTimer) clearInterval(sleepScanTimer);
  sleepScanTimer = setInterval(sleepIdleTabs, 30000);
  sleepScanTimer.unref?.();
  ipcMain.on('i18n:sync', event => { event.returnValue = i18n.catalog(); });
  ipcMain.handle('aria2:settings', aria2Settings);
  ipcMain.handle('download:settings', manageDownloadSettings);
  ipcMain.handle('font:list', async event => ({ fonts: trustShell(event) ? await listSystemFonts() : [] }));
  ipcMain.handle('browser:state', event => trustShell(event) ? buildStateMessage(true) : null);
  ipcMain.on('browser:action', handle);
  ipcMain.on('page:reader', handleReaderEvent);
  ipcMain.on('password:offer', offerPassword);
  ipcMain.handle('password:manage', passwordAction);
  ipcMain.handle('password:autofill-list', passwordAutofillCandidates);
  ipcMain.handle('password:autofill-fill', passwordAutofillCredential);
  ipcMain.handle('browser:clear-data', deleteBrowserData);
  ipcMain.handle('history:manage', manageHistory);
  ipcMain.handle('translation:settings', translationSettings);
  ipcMain.handle('ai:settings', aiSettings);
  ipcMain.handle('agent:manage', manageAgent);
  ipcMain.handle('about:manage', manageAbout);
  ipcMain.handle('translation:request', translateParagraph);
  ipcMain.handle('translation:palette', event => {
    const owned = [...tabs.values()].some(tab => tab.view?.webContents === event.sender);
    return owned && event.senderFrame === event.sender.mainFrame ? translation?.read()?.palette ?? 0 : 0;
  });
  const startupUrls = pendingExternalUrls.splice(0);
  if (startupUrls.length) {
    for (const [index, url] of startupUrls.entries()) createTab(url, index === startupUrls.length - 1);
  } else {
    createTab();
  }
  if (devServer) window.loadURL(devServer).catch(() => {});
  else window.loadFile(path.join(__dirname, '../..', 'dist', 'renderer', 'index.html'));
  setImmediate(() => {
    require('./ai').openAI(path.join(app.getPath('userData'), 'ai.bin'), path.join(app.getPath('userData'), 'translation.bin')).then(async service => {
      ai = service;
      return openTranslation(path.join(app.getPath('userData'), 'translation.bin'), service);
    }).then(store => {
      translation = store;
      translationStatus = '';
      translationError = '';
      for (const { view } of tabs.values()) view?.webContents.send('translation:palette', store.read()?.palette ?? 0);
      publish();
    }).catch(error => {
      translationStatus = 'error';
      translationError = error.message;
      publish();
    });
    openPasswords(path.join(app.getPath('userData'), 'passwords.bin')).then(store => {
      passwords = store;
      passwordStatus = '';
      publish();
    }).catch(() => {
      passwordStatus = 'openFailed';
      publish();
    });
  });
});
// 退出时按安全设置清理指定的本地浏览数据，复用“删除浏览数据”的同一套清理逻辑。
async function clearDataOnExit() {
  const settings = security?.settings();
  if (!settings?.clearOnExit || !profile) return;
  const selection = [];
  if (settings.clearCacheOnExit) selection.push('cache');
  if (settings.clearCookiesOnExit) selection.push('sites');
  if (settings.clearHistoryOnExit && browsingHistory) selection.push('history');
  if (!selection.length) return;
  await clearBrowsingData(selection, profile, browsingHistory, downloads, closedTabs, null, 0, null);
}

let quitFlushed = false;
app.on('before-quit', event => {
  if (quitFlushed) return;
  quitFlushed = true;
  event.preventDefault();
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, 3000); });
  const tasks = [
    Promise.resolve(agent?.flush?.()).catch(() => {}),
    clearDataOnExit().catch(() => console.error('Failed to clear browsing data on exit')),
  ];
  Promise.race([Promise.allSettled(tasks), timeout]).finally(() => {
    clearTimeout(timer);
    // A4/P4/A7：退出清理（agent.dispose、provider disposeAll、降级控制器 dispose、lag 采样器停止、浮条销毁）。
    disposeAgentHost();
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());

module.exports = { buildPageMenu, buildTabMenu, buildBookmarkMenu, buildBookmarkFolderMenu };
