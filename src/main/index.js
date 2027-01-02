const { app, BrowserWindow, Menu, WebContentsView, clipboard, dialog, ipcMain, nativeImage, nativeTheme, protocol, screen, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { createPrivateSessions } = require('./private-sessions');
const { createDownloads } = require('./downloads');
const { createIconLoader, trackIconRedirects } = require('./page-icons');
const { clearBrowsingData } = require('./browsing-data');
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
const { applyPagePermissionPolicy, applyShellPermissionPolicy, isDocumentPictureInPictureRequest } = require('./page-capabilities');
const { openDocumentPictureInPicture, closeDocumentPictureInPicture, closeAllDocumentPictureInPicture } = require('./document-pip');
const { readerState, canReadPage } = require('./reader');
const { fontWebPreferences } = require('./font-settings');
const { listSystemFonts } = require('./font-list');
const { shortcutActionForInput } = require('./shortcut-settings');
const { defaultSecuritySettings } = require('./security-settings');
const { createSecurity } = require('./security');
const { canSleepTab, idleSleepTabIds, resolveSleepUrl, wakeUrl, rendererMemoryMB } = require('./tab-sleep');
const { bookmarkIconOrigins, associateBookmarkIcons } = require('./bookmarks');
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
const { consoleEventPayload } = require('./agent-host');
const { t } = i18n;
const { createDownloadController } = require('./app/download-controller');
const { createDownloadEnginesController } = require('./app/download-engines-controller');
const { createBookmarkController } = require('./app/bookmark-controller');
const { createPasswordController } = require('./app/password-controller');
const { createHistoryController } = require('./app/history-controller');
const { createSettingsController } = require('./app/settings-controller');
const { createAgentController } = require('./app/agent-controller');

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
let bookmarkController;
const settingsController = createSettingsController({
  app, Menu, nativeTheme, isMac,
  getWindow: () => window,
  getTabs: () => tabs,
  getPanel: () => panel,
  getProfile: () => profile,
  publish, publishFull, layout, touchTabs, schedulePublish,
  syncBookmarkIconTheme: dark => bookmarkController.syncBookmarkIconTheme(dark),
  rebuildApplicationMenu: buildApplicationMenu,
  getFullscreenExit: () => fullscreenExit,
});

let sleepScanTimer = 0;
// 硬件加速必须在 ready 之前决定：设置控制器在构造阶段读取性能设置文件。
if (!settingsController.hardwareAccelerationAtLaunch) app.disableHardwareAcceleration();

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
let iconLoader;
let popupRendererUrl;
let toolsOpen = false;
let pageControls;
let toolsMenu;
let tabMenu;
let tabMenuTargetId = null;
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
let translation;
let ai;
let aiTesting = false;
let translationStatus = 'loading';
let translationError = '';
const translationRequests = new Map();
let publishTimer;
let adblockPublishTimer;
let lastPublishedBookmarks;
let lastPublishedTopSites;
let lastPublishedTabs = new Map();
let lastPublishedTabOrder = '';
let lastPublishedControls;
let resizeTimer;
let showFallbackTimer;
let windowShown = false;
const prewarmTimers = [];
const publishedFields = new Map();
const tabStateTtl = 2000;
const emptyAdblockState = { enabled: true, updating: false, updatedAt: 0, message: '', rules: [], customUrls: [] };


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
    agentController.refresh();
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


// 燕灵语音输入：先查询是否已配置可用的语音识别模型，再接收录音并转写为文字。
// 仅信任主窗口外壳；录音数据只在内存中传递并转发至用户配置的提供商，不写盘。
async function speechStatus(event) {
  if (!trustShell(event)) return { error: t('common.error.notAllowed') };
  if (!ai) return { error: t('ai.error.notReady') };
  try {
    return ai.speechStatus();
  } catch (error) {
    return { error: error.message || t('ai.error.requestError') };
  }
}

async function speechTranscribe(event, payload) {
  if (!trustShell(event)) return { error: t('common.error.notAllowed') };
  if (!ai) return { error: t('ai.error.notReady') };
  try {
    const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const language = i18n.getLanguage().startsWith('zh') ? 'zh' : 'en';
    return await ai.transcribe({ ...input, language });
  } catch (error) {
    return { error: error.message || t('ai.error.requestError') };
  }
}

function trustShell(event) {
  return window && !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;
}
async function manageAbout(event, action, value) {
  if (!trustShell(event)) return { error: t('common.error.notAllowed') };
  if (!aboutUpdater) return { error: t('about.error.notReady') };
  return aboutUpdater.handle(action, value);
}

const downloadController = createDownloadController({
  app, dialog, t,
  isTrustedShell: trustShell,
  getWindow: () => window,
});

// 下载引擎（aria2c / curl）注册表与设置控制器：候选列表给下载会话，commandFor('aria2c') 给更新器。
const downloadEnginesController = createDownloadEnginesController({
  app, t,
  isTrustedShell: trustShell,
});

const historyController = createHistoryController({
  app,
  getTabs: () => tabs,
  getActive: () => active,
  getPanel: () => panel,
  isTrustedShell: trustShell,
  publish, schedulePublish, navigate, createTab,
});

bookmarkController = createBookmarkController({
  app, dialog, Menu, nativeImage, nativeTheme,
  getWindow: () => window,
  getTabs: () => tabs,
  getActive: () => active,
  getPanel: () => panel,
  getProfile: () => profile,
  getHistory: () => historyController.browsingHistory,
  getIconLoader: () => iconLoader,
  getPopupRendererUrl: () => popupRendererUrl,
  publish, send, layout, togglePanel, navigate, createTab, writeClipboardText,
  touchTab,
  scheduleTopSitesRefresh: () => historyController.scheduleTopSitesRefresh(),
  setHistoryMessage: message => { historyController.historyMessage = message; },
  closeAddressSuggestions: () => addressSuggestions?.close('dismiss'),
  uiAppearanceSnapshot: () => settingsController.uiAppearanceSnapshot(),
  shortcutAccelerator: id => settingsController.shortcutAccelerator(id),
  shortcutAccelerators: () => settingsController.shortcutAccelerators(),
});

const passwordController = createPasswordController({
  app, dialog,
  getWindow: () => window,
  getTabs: () => tabs,
  getActive: () => active,
  getPanel: () => panel,
  getSecurity: () => security,
  publish, layout, togglePanel,
  isTrustedShell: trustShell,
});

const agentController = createAgentController({
  app, nativeTheme, nativeImage,
  getWindow: () => window,
  getActive: () => active,
  getPanel: () => panel,
  getSecurity: () => security,
  getAdBlocker: () => adBlocker,
  getPageControls: () => pageControls,
  getAddressSuggestions: () => addressSuggestions,
  getAi: () => ai,
  tabState,
  isTrustedShell: trustShell,
  tabs, internalPages,
  publish, schedulePublish, layout, send, togglePanel, navigate, createTab, close, select,
  settingsController, bookmarkController, passwordController, historyController,
});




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


function schedulePublish() {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = undefined;
    publish();
  }, 16);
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
  return { ...base, savedPasswords: passwordController.passwords?.list().length ?? 0 };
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
  const offer = passwordController.passwordOffer && { origin: passwordController.passwordOffer.origin, username: passwordController.passwordOffer.username };
  const topSites = historyController.currentTopSites();
  const controls = pageControls.state();
  // 标量/轻量字段逐项比对，只下发发生变化的部分，避免每次发布都跨进程传输整包配置。
  const fields = {
    language: i18n.getLanguage(),
    languagePreference: i18n.getPreference(),
    systemLanguage: i18n.getSystemDefault(),
    languageMessage: settingsController.languageMessage,
    theme: { mode: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors, message: settingsController.themeMessage },
    font: { ...settingsController.fontSettings, message: settingsController.fontSettingsMessage },
    ui: { ...settingsController.uiSettings, message: settingsController.uiMessage },
    shortcuts: settingsController.shortcutState(),
    performance: settingsController.performanceSnapshot(),
    active, panel, offer,
    agent: { open: agentController.agentOpen, width: agentController.agentWidth, position: agentController.agentPosition },
    bookmarkMessage: bookmarkController.bookmarkMessage, bookmarkRevision: bookmarkController.bookmarkRevision,
    bookmarkIconSyncing: bookmarkController.bookmarkIconSyncing, bookmarkLinkCheck: bookmarkController.bookmarkLinkCheck,
    bookmarkBarVisible: bookmarkController.showBookmarkBar(), bookmarkBarMode: bookmarkController.bookmarkBarMode, toolsOpen, historyRevision: historyController.historyRevision, historyMessage: historyController.historyMessage,
    defaultBrowser: { ...settingsController.defaultBrowserState, message: settingsController.defaultBrowserMessage },
    passwords: panel === 'passwords' ? passwordController.passwords?.list() ?? [] : [],
    passwordStatus: passwordController.passwordStatusText(), passwordMessage: passwordController.passwordMessage, passwordReady: Boolean(passwordController.passwords),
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
  if (full || bookmarkController.bookmarks !== lastPublishedBookmarks) {
    lastPublishedBookmarks = bookmarkController.bookmarks;
    message.bookmarks = bookmarkController.bookmarks;
    message.favicons = bookmarkController.bookmarks.filter(item => item.url && item.favicon).map(item => ({ url: item.url, favicon: item.favicon }));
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
  settingsController.syncPerformanceMonitor();
  send('browser:state', buildStateMessage(true));
  toolsMenu?.update();
  bookmarkController.updatePopups();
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
  settingsController.syncPerformanceMonitor();
  const message = buildStateMessage(false);
  if (Object.keys(message).length) send('browser:state', message);
  toolsMenu?.update();
  bookmarkController.updateQuick();
  siteControls?.update();
  adblockPopup?.update();
  syncFindPopup();
}




function chromeTop() {
  return settingsController.verticalTabBar() ? toolbarHeight : chromeHeight;
}

function layout() {
  if (!window || window.isDestroyed()) return;
  const [width, height] = window.getContentSize();
  // 网页全屏（HTML Fullscreen）时页面视图铺满整个窗口，不保留浏览器界面与燕灵侧栏占位。
  const htmlFullscreen = Boolean(htmlFullscreenTab && htmlFullscreenTab.id === active);
  const fullscreen = htmlFullscreen || window.isFullScreen();
  const top = fullscreen ? 0 : chromeTop() + (passwordController.passwordOffer ? 48 : 0) + (bookmarkController.showBookmarkBar() ? bookmarkBarHeight : 1);
  // 垂直标签栏位于左侧边栏；全屏时与浏览器顶部栏一起隐藏。
  const rail = fullscreen ? 0 : settingsController.verticalTabBar() ? settingsController.uiSettings.tabBarWidth : 0;
  // 燕灵侧栏可停靠左右两侧，网页视图让出侧栏宽度以保持并排可见。
  const sidebar = htmlFullscreen ? 0 : agentController.agentSidebarWidth(width);
  const pageWidth = Math.max(0, width - rail - sidebar);
  const pageX = rail + (htmlFullscreen || agentController.agentPosition !== 'left' ? 0 : sidebar);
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
  if (active !== id) passwordController.clearOffer();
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
    ui: settingsController.uiAppearanceSnapshot(),
  };
}

// 弹窗悬浮在页面右上角：位于工具栏（含密码提示条与书签栏）下方，全屏时贴近顶部。
function findPopupTop() {
  if (window.isFullScreen()) return 8;
  return chromeTop() + (passwordController.passwordOffer ? 48 : 0) + (bookmarkController.showBookmarkBar() ? bookmarkBarHeight : 1) + 6;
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
    id: 'tab-private', label: t('tabs.incognito'), accelerator: settingsController.shortcutAccelerator('new-private-tab'),
    click: () => createTab(undefined, true, true),
  });
}

function buildTabMenu(id) {
  const tab = tabs.get(id);
  const entries = [
    menuItem('panel-top', { id: 'tab-new', label: t('tabs.newTab'), accelerator: settingsController.shortcutAccelerator('new-tab'), click: () => createTab() }),
    privateTabItem(),
    menuItem('undo-2', { id: 'tab-restore', label: t('tabs.restore'), accelerator: settingsController.shortcutAccelerator('restore-tab'), enabled: closedTabs.length > 0, click: restoreTab }),
    { type: 'separator' },
    menuItem('panel-top', {
      id: 'tab-bar-top', label: t('settings.tabBar.top'), type: 'radio', checked: !settingsController.verticalTabBar(),
      click: () => settingsController.setTabBarPosition('top'),
    }),
    menuItem('panel-top', {
      id: 'tab-bar-left', label: t('settings.tabBar.left'), type: 'radio', checked: settingsController.verticalTabBar(),
      click: () => settingsController.setTabBarPosition('left'),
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
    menuItem('rotate-cw', { id: 'tab-reload', label: t('tabs.reload'), accelerator: settingsController.shortcutAccelerator('reload'), enabled: !tab.home && !tab.panel, click: () => reloadTab(tab, false) }),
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
    menuItem('x', { id: 'tab-close', label: t('tabs.close'), accelerator: settingsController.shortcutAccelerator('close-tab'), click: () => close(id) }),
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
    tabBarPosition: settingsController.uiSettings.tabBarPosition,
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
    ui: settingsController.uiAppearanceSnapshot(),
    shortcuts: settingsController.shortcutAccelerators(),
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
    case 'tab-bar-position': if (typeof value === 'string') settingsController.setTabBarPosition(value); break;
  }
}


function popupMenu(menu, value, callback) {
  const { x, y } = value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const [width, height] = window.getContentSize();
  menu.popup({ window, callback, x: Math.round(Math.max(0, Math.min(x, width))), y: Math.round(Math.max(0, Math.min(y, height))) });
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
  if (!settingsController.performanceSettings.tabSleep) return;
  const timeout = settingsController.performanceSettings.tabSleepMinutes * 60000;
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
  url.searchParams.set('uiFont', settingsController.uiSettings.font);
  url.searchParams.set('uiSize', settingsController.uiSettings.size);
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
  href.searchParams.set('uiFont', settingsController.uiSettings.font);
  href.searchParams.set('uiSize', settingsController.uiSettings.size);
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
    await clearBrowsingData(selection, target ? tabs.get(active)?.view?.webContents.session ?? profile : profile, historyController.browsingHistory, downloads, closedTabs, target?.origin ?? null, minutes, passwordController.passwords);
    if (selection.includes('history')) {
      historyController.bumpRevision();
      historyController.historyMessage = '';
      historyController.clearTopSitesCache();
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
    if (tab.panel === 'settings' && name !== 'settings') settingsController.shortcutCapture = false;
    if (name === 'settings') {
      void settingsController.refreshDefaultBrowser(true);
      void settingsController.refreshPerformanceCache();
    }
    if (tab.panel === name) return;
    if (tab.panel) {
      tab.panelHistory.push(tab.panel);
      tab.panelForward = [];
    }
    tab.panel = name;
    if (name === 'passwords') passwordController.resetMessage();
    if (tab.id === active) {
      panel = name;
      window.webContents.focus();
    }
    layout();
    publish();
    return;
  }
  if (!tab.panel) return;
  if (tab.panel === 'passwords') passwordController.resetMessage();
  if (tab.panel === 'settings') settingsController.shortcutCapture = false;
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

function toggleTranslation() {
  togglePanel('translation');
  const tab = tabs.get(active);
  if (!panel && tab && !tab.home && !tab.error && tab.view) tab.view.webContents.focus();
}

// 菜单与快捷键不再单独打开配置面板：统一进入设置页并定位到对应分类。
function openSettingsSection(section) {
  send('browser:settings-section', section);
  togglePanel('settings', true);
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
    case 'toggle-theme': settingsController.setTheme(nativeTheme.shouldUseDarkColors ? 'light' : 'dark'); break;
    case 'clear-cache': void settingsController.clearPerformanceCache(); break;
    case 'new-folder': bookmarkController.bookmarkCommand('folder'); break;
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
  if (id === 'theme-set') { settingsController.setTheme(value); return; }
  if (pageControls.act(id)) return;
  switch (id) {
    case 'passwords': togglePanel('passwords', true); break;
    case 'bookmarks': togglePanel('bookmarks', true); break;
    case 'downloads': togglePanel('downloads', true); break;
    case 'history': togglePanel('history', true); break;
    case 'clear-browsing-data': openDataDialog(null); break;
    case 'settings': togglePanel('settings', true); break;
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
    ui: settingsController.uiAppearanceSnapshot(),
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
    case 'agent': agentController.toggleAgent(); return true;
    case 'reader': toggleReader(); return true;
    case 'history': togglePanel('history'); return true;
    case 'bookmark-current': bookmarkController.toggleBookmark(tabs.get(active)); return true;
    case 'bookmarks': togglePanel('bookmarks'); return true;
    case 'passwords': togglePanel('passwords'); return true;
    case 'ai': openSettingsSection('ai'); return true;
    case 'translation': openSettingsSection('translation'); return true;
    case 'engines': openSettingsSection('engines'); return true;
    case 'bookmark-bar': bookmarkController.setBookmarkBarMode(bookmarkController.bookmarkBarMode === 'always' ? 'home' : 'always'); return true;
    case 'theme': settingsController.setTheme(nativeTheme.shouldUseDarkColors ? 'light' : 'dark'); return true;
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
  if (settingsController.shortcutCapture) return;
  const key = String(input.key || '').toLowerCase();
  if (bookmarkController.bookmarkRenaming && key === 'escape') return;
  if (addressSuggestions.handleEscape(event, input)) return;
  const control = input.control || input.meta;
  const page = tabs.get(active)?.view?.webContents;
  const matched = shortcutActionForInput(settingsController.shortcutSettings, input, isMac);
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
    { label: t('toolsmenu.zoomOut'), accelerator: settingsController.shortcutAccelerator('zoom-out'), registerAccelerator: false, enabled: controls.canZoomOut, click: () => pageControls.act('zoom-out') },
    { label: t('toolsmenu.resetZoom'), accelerator: settingsController.shortcutAccelerator('zoom-reset'), registerAccelerator: false, enabled: controls.canResetZoom, click: () => pageControls.act('zoom-reset') },
    { label: t('toolsmenu.zoomIn'), accelerator: settingsController.shortcutAccelerator('zoom-in'), registerAccelerator: false, enabled: controls.canZoomIn, click: () => pageControls.act('zoom-in') },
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
      menuItem('arrow-left', { label: t('menu.back'), accelerator: settingsController.shortcutAccelerator('back'), enabled: history.canGoBack(), click: () => history.goBack() }),
      menuItem('arrow-right', { label: t('menu.forward'), accelerator: settingsController.shortcutAccelerator('forward'), enabled: history.canGoForward(), click: () => history.goForward() }),
      menuItem('rotate-cw', { label: t('menu.reload'), accelerator: settingsController.shortcutAccelerator('reload'), click: () => page.reload() }),
    ],
  ].filter(Boolean);

  const items = groups.flatMap((group, index) => index ? [{ type: 'separator' }, ...group] : group);
  // A7 一等公民入口：右键菜单顶部插入 4 个 AI 入口（ask/summarize/explain/translate），组后接分隔符。
  const entryItems = agentController.buildAgentEntryMenuItems(selectionText);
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
      ...fontWebPreferences(settingsController.fontSettings),
      backgroundThrottling: settingsController.performanceSettings.backgroundThrottling,
    },
  });
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1d2320' : '#f5f4ee');
  tab.view = view;
  window.contentView.addChildView(view);
  const page = view.webContents;
  pageControls.observe(page);
  page.on('dom-ready', () => {
    agentEvents.publish(AGENT_EVENTS.DOM_READY, { tabId: tab.id, url: httpUrl(page.getURL()) || '', incognito: tab.incognito });
    void settingsController.applyFontSettingsToPage(page);
    void page.insertCSS([
      'html::-webkit-scrollbar, body::-webkit-scrollbar { width: 8px !important; height: 8px !important; }',
      'html::-webkit-scrollbar-track, body::-webkit-scrollbar-track { background: transparent; }',
      'html::-webkit-scrollbar-thumb, body::-webkit-scrollbar-thumb { background: rgba(128, 128, 128, .42); border-radius: 4px; }',
      'html::-webkit-scrollbar-thumb:hover, body::-webkit-scrollbar-thumb:hover { background: rgba(128, 128, 128, .62); }',
      'html::-webkit-scrollbar-corner, body::-webkit-scrollbar-corner { background: transparent; }',
    ].join('\n')).catch(() => {});
  });
  if (!tab.incognito) trackIconRedirects(page, (sources, target) => {
    const associated = associateBookmarkIcons(bookmarkController.bookmarks, sources, target);
    if (associated !== bookmarkController.bookmarks) bookmarkController.saveBookmarks(bookmarkController.withCachedIcons(associated), bookmarkController.bookmarkMessage);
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
        tab.favicon = historyController.browsingHistory?.icon(origin, nativeTheme.shouldUseDarkColors);
      } catch {
        historyController.historyMessage = t('history.error.iconRead');
      }
      tab.favicon ??= bookmarkController.bookmarks.find(item => item.favicon && item.url === target)?.favicon
        ?? bookmarkController.bookmarks.find(item => item.favicon && bookmarkIconOrigins(item.url, item.iconUrl).includes(origin))?.favicon;
      tab.iconCached = Boolean(tab.favicon);
    }
    if (tab.skipVisitUrl === target) tab.visitId = null;
    else historyController.recordVisit(tab, target);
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
    historyController.recordVisit(tab, target);
    historyController.updateVisitTitle(tab, page.getTitle());
    schedulePublish();
    agentEvents.publish(AGENT_EVENTS.NAVIGATION_FINISH, {
      tabId: tab.id, url: httpUrl(target) || '', inPage: true, incognito: tab.incognito,
    });
  });
  page.on('page-title-updated', (_event, title) => {
    touchTab(tab);
    historyController.updateVisitTitle(tab, title);
    schedulePublish();
    agentEvents.publish(AGENT_EVENTS.TITLE_UPDATE, { tabId: tab.id, title: typeof title === 'string' ? title : '' });
  });
  page.ipc.on('page:icons', async (event, sources, dark, alternate) => {
    if (event.senderFrame !== page.mainFrame || dark !== nativeTheme.shouldUseDarkColors) return;
    const selection = { dark, sources };
    tab.iconSources = selection;
    void bookmarkController.refreshPageIcon(tab, sources);
    if (!alternate.length || !tab.visitId) return;
    const origin = URL.parse(page.getURL())?.origin;
    if (!origin || tab.error) return;
    if (!bookmarkController.bookmarks.some(item => item.url && bookmarkIconOrigins(item.url, item.iconUrl).includes(origin))) return;
    const favicon = await iconLoader.loadAlternate(alternate);
    if (!favicon || tab.iconSources !== selection || page.isDestroyed() || tab.error) return;
    try {
      historyController.browsingHistory.saveIcon(origin, favicon, tab.visitId, !dark);
      historyController.scheduleTopSitesRefresh();
    } catch {
      historyController.historyMessage = t('history.error.iconCache');
    }
  });
  page.on('did-finish-load', () => {
    touchTab(tab);
    if (tab.findOpen && tab.findQuery) page.findInPage(tab.findQuery, { forward: true, findNext: true });
    historyController.updateVisitTitle(tab, page.getTitle());
    schedulePublish();
    if (!tab.iconRequest) void bookmarkController.refreshPageIcon(tab, tab.iconSources?.sources ?? []);
    agentEvents.publish(AGENT_EVENTS.NAVIGATION_FINISH, {
      tabId: tab.id, url: httpUrl(page.getURL()) || '', title: page.getTitle(), incognito: tab.incognito,
    });
  });
  page.on('page-favicon-updated', (_event, sources) => {
    if (sources.length && !tab.iconSources?.sources.length) void bookmarkController.refreshPageIcon(tab, sources);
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
    case 'theme-set': settingsController.setTheme(value); break;
    case 'language-set': settingsController.setLanguage(value); break;
    case 'font-set': settingsController.setFontSettings(value); break;
    case 'ui-set': settingsController.setUiSettings(value); break;
    case 'tab-bar-width': settingsController.setTabBarWidth(value); break;
    case 'shortcut-capture': settingsController.shortcutCapture = value === true; break;
    case 'shortcut-set':
      settingsController.shortcutCapture = false;
      if (value && typeof value === 'object') settingsController.setShortcut(value.id, value.accelerator);
      break;
    case 'shortcut-reset':
      settingsController.shortcutCapture = false;
      if (typeof value === 'string') settingsController.resetShortcut(value);
      break;
    case 'shortcut-reset-all':
      settingsController.shortcutCapture = false;
      settingsController.resetAllShortcuts();
      break;
    case 'performance-set': settingsController.setPerformanceSettings(value); break;
    case 'performance-refresh': if (panel === 'settings') void settingsController.refreshPerformanceCache(); break;
    case 'performance-clear-cache': if (panel === 'settings') void settingsController.clearPerformanceCache(); break;
    case 'security-set': security?.update(value); break;
    case 'security-reset': security?.reset(); break;
    case 'security-refresh':
      if (panel === 'settings') void security?.refreshEncryption().then(() => publish());
      break;
    case 'security-clear-data':
      if (panel === 'settings') openDataDialog(null);
      break;
    case 'performance-relaunch':
      if (settingsController.performanceSettings.hardwareAcceleration !== settingsController.hardwareAccelerationAtLaunch) {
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
    case 'bookmark-context-menu': bookmarkController.showBookmarkContextMenu(value); break;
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
    case 'bookmark-rename-end': bookmarkController.bookmarkRenaming = false; break;
    case 'bookmark-rename': bookmarkController.bookmarkRenaming = false; bookmarkController.renameBookmark(value); break;
    case 'bookmark-open-new':
      if (bookmarkController.bookmarks.some(item => item.url === value)) createTab(value, false);
      break;
    case 'navigate': {
      const input = typeof value === 'string' ? value : value?.input;
      if (!tab || typeof input !== 'string' || !input.trim()) break;
      // A7 地址栏 AI 命令（'?query' / 'ai query'）：仅用户地址栏导航路径生效，不拦截 agentBrowser 工具导航。
      const aiCommand = require('./agent-entries').parseAddressAiCommand(input);
      if (aiCommand.matched) {
        agentController.handleAddressAiCommand(aiCommand.query);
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
      if (passwordController.passwords && panel === 'passwords') void passwordController.importPasswordsFromFile();
      break;
    case 'password-export':
      if (passwordController.passwords && panel === 'passwords') void passwordController.exportPasswords();
      break;
    case 'history': togglePanel('history'); break;
    case 'bookmark-bar-mode': if (typeof value === 'string') bookmarkController.setBookmarkBarMode(value); break;
    case 'default-browser-set': void settingsController.requestDefaultBrowser(); break;
    case 'ai': togglePanel('ai'); break;
    case 'agent-toggle': agentController.toggleAgent(typeof value === 'boolean' ? value : undefined); break;
    case 'agent-width': agentController.setAgentWidth(value); break;
    case 'agent-position': agentController.setAgentPosition(value); break;
    case 'translation': toggleTranslation(); break;
    case 'settings': togglePanel('settings'); break;
    case 'open-settings': togglePanel('settings', true); break;
    case 'engines': togglePanel('engines'); break;
    case 'tools': openToolsMenu(); break;
    case 'bookmark-manage': togglePanel('bookmarks', true); break;
    case 'password-accept':
    case 'password-dismiss': passwordController.handleOfferAction(action); break;
    case 'bookmark-import':
    case 'bookmark-export':
      void bookmarkController.exchangeBookmarks(action);
      break;
    case 'bookmark-sync-icons':
      void bookmarkController.syncBookmarkFavicons();
      break;
    case 'bookmark-check-links':
      void bookmarkController.checkBookmarkUrls();
      break;
    case 'bookmark-clear-invalid': bookmarkController.clearInvalid(value); break;
    case 'bookmark-toggle': bookmarkController.toggleBookmark(tab, value); break;
    case 'reader-toggle': toggleReader(); break;
    case 'copy-address': {
      const address = tab ? tabAddress(tab) || tab.view?.webContents.getURL() || '' : '';
      if (address) writeClipboardText(address);
      break;
    }
    case 'bookmark-folder-menu':
      bookmarkController.showBookmarkPopup(value);
      break;
    case 'bookmark-drag-end': bookmarkController.endDrag(); break;
    case 'bookmark-reorder': bookmarkController.reorderBookmark(value); break;
    case 'bookmark-open':
      if (bookmarkController.bookmarks.some(item => item.url === value)) navigate(tab, value);
      break;
    case 'bookmark-folder-add':
    case 'bookmark-edit':
    case 'bookmark-move':
    case 'bookmark-delete-many':
      bookmarkController.applyUpdate(action, value);
      break;
    case 'cancel': downloads.get(value)?.cancel?.(); break;
    case 'download-pause': downloads.get(value)?.pause?.(); break;
    case 'download-resume': downloads.get(value)?.resume?.(); break;
    case 'download-retry': downloads.get(value)?.retry?.(); break;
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
    [850, () => bookmarkController.prewarmMenu()],
    [950, () => bookmarkController.prewarmQuick()],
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
  void settingsController.refreshDefaultBrowser();
  const hydrate = setTimeout(() => {
    const index = prewarmTimers.indexOf(hydrate);
    if (index >= 0) prewarmTimers.splice(index, 1);
    bookmarkController.hydrateBookmarkIcons();
  }, 400);
  hydrate.unref?.();
  prewarmTimers.push(hydrate);
  schedulePrewarm();
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  // 先异步探测 safeStorage 可用性（Electron 已弃用同步 isEncryptionAvailable），再创建窗口与注册 IPC。
  await agentController.probeSafeStorage();
  if (process.platform === 'win32') app.setAppUserModelId('com.petrel.browser');
  if (isMac) Menu.setApplicationMenu(buildApplicationMenu());
  i18n.initLanguage(app.getPath('userData'), app.getLocale());
  settingsController.load();
  settingsController.initDefaultBrowser(createDefaultBrowser({
    execPath: process.execPath,
    appPath: app.isPackaged ? null : app.getAppPath(),
    development: !app.isPackaged && process.argv.includes('--dev'),
    // 未打包运行时只读检测，避免开发态把系统注册表写成 electron.exe + 源码目录。
    readonly: !app.isPackaged,
    openSettings: uri => shell.openExternal(uri),
  }));
  bookmarkController.loadBookmarks();
  downloadController.load();
  downloadEnginesController.load();
  agentController.loadPreferences();
  historyController.init();
  bookmarkController.loadBarMode();
  profile = session.fromPartition('persist:petrel');
  registerInternalProtocol(profile, internalPage);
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
      if (!security?.settings().passwordSavePrompt && passwordController.passwordOffer) {
        passwordController.clearOffer();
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
      : { titleBarOverlay: settingsController.titleBarOverlay() }),
    webPreferences: { preload: path.join(__dirname, '../preload/shell.js'), sandbox: true },
  });
  window.once('ready-to-show', () => {
    showFallbackTimer = setTimeout(showMainWindow, 1500);
    showFallbackTimer.unref?.();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  applyShellPermissionPolicy(window.webContents.session, window.webContents);
  const devServer = !app.isPackaged && process.env.VITE_DEV_SERVER_URL;
  // 独立窗口的地址统一附带主题、语言与界面字体参数，渲染端首帧即可正确显示。
  const popupAppearance = () => ({
    theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    language: i18n.getLanguage(),
    ui: settingsController.uiAppearanceSnapshot(),
  });
  popupRendererUrl = file => () => {
    const href = devServer ? new URL('/' + file, devServer).href
      : pathToFileURL(path.join(__dirname, '../../dist/renderer', file)).href;
    return popupBootstrapUrl(href, popupAppearance());
  };
  addressSuggestions = createAddressSuggestions({
    owner: window,
    getHistory: () => historyController.browsingHistory,
    getBookmarks: () => bookmarkController.bookmarks,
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
    getUi: settingsController.uiAppearanceSnapshot,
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
      ui: settingsController.uiAppearanceSnapshot(),
      shortcuts: settingsController.shortcutAccelerators(),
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
  bookmarkController.bindMenu(createBookmarkMenu({
    owner: window,
    rendererUrl: popupRendererUrl('bookmark-menu.html'),
    getState: bookmarkController.bookmarkMenuState,
    onAction: bookmarkController.runBookmarkMenuAction,
  }));
  bookmarkController.bindQuick(createBookmarkQuick({
    owner: window,
    rendererUrl: popupRendererUrl('bookmark-quick.html'),
    getState: bookmarkController.bookmarkQuickState,
    onSave: bookmarkController.saveBookmarkQuick,
    onRemove: bookmarkController.removeBookmarkQuick,
  }));
  aboutUpdater = createUpdater({ onChange: () => publish(), aria2Command: () => downloadEnginesController.commandFor('aria2c') });
  aboutUpdater.start();
  // P3 / PF7：Agent 实例改为按需创建（见 ensureAgent）；启动路径不再 require('./agent') 或创建实例。
  siteControls = createSiteControls({
    owner: window,
    rendererUrl: popupRendererUrl('site-controls.html'),
    getState: () => {
      const origin = currentSite();
      const dark = nativeTheme.shouldUseDarkColors;
      const language = i18n.getLanguage();
      const ui = settingsController.uiAppearanceSnapshot();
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
  nativeTheme.on('updated', settingsController.applyTheme);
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
  window.on('focus', settingsController.syncDefaultBrowser);
  // 回到窗口时重查已下载文件是否存在：在资源管理器删除文件后切回浏览器即可看到删除状态。
  window.on('focus', () => { if (panel === 'downloads') sendDownloads(true); });
  window.on('focus', () => agentEvents.publish(AGENT_EVENTS.WINDOW_FOCUS, { focused: true }));
  window.on('blur', () => agentEvents.publish(AGENT_EVENTS.WINDOW_FOCUS, { focused: false }));
  window.on('closed', () => {
    closeAllDocumentPictureInPicture();
    stopFullscreenWatch();
    settingsController.stopPerformanceMonitor();
    // A4/P4：卸载降级信号并停止采集。
    agentController.deactivateAgentHost();
    agentEvents.dispose();
    if (sleepScanTimer) {
      clearInterval(sleepScanTimer);
      sleepScanTimer = 0;
    }
    if (publishTimer) clearTimeout(publishTimer);
    historyController.dispose();
    if (resizeTimer) clearTimeout(resizeTimer);
    agentController.clearTimers();
    settingsController.clearTabBarWidthTimer();
    agentController.flush();
    if (prewarmTimers.length) for (const timer of prewarmTimers) clearTimeout(timer);
    prewarmTimers.length = 0;
    nativeTheme.off('updated', settingsController.applyTheme);
    for (const tab of tabs.values()) disposeTab(tab);
    tabs.clear();
  });
  downloads = createDownloads({
    dialog, window, session: profile, downloadsPath: app.getPath('downloads'),
    file: path.join(app.getPath('userData'), 'downloads.json'),
    engines: { list: () => downloadEnginesController.candidates() },
    downloadOptions: () => ({
      directory: downloadController.settings.directory || app.getPath('downloads'),
      ask: downloadController.settings.ask,
    }),
    publish: rows => send('browser:downloads', rows),
    publishProgress: rows => send('browser:download-progress', rows),
    shouldPublish: () => panel === 'downloads',
    observeResponse: handler => security.observeResponse(profile, handler),
    // A4 事件上游：下载开始/结束摘要（无订阅者时 publishDownloadEvent 直接返回）。
    onStart: row => agentController.publishDownloadEvent(AGENT_EVENTS.DOWNLOAD_START, row),
    onDone: row => agentController.publishDownloadEvent(AGENT_EVENTS.DOWNLOAD_DONE, row),
  });
  if (sleepScanTimer) clearInterval(sleepScanTimer);
  sleepScanTimer = setInterval(sleepIdleTabs, 30000);
  sleepScanTimer.unref?.();
  ipcMain.on('i18n:sync', event => { event.returnValue = i18n.catalog(); });
  ipcMain.handle('download-engines:settings', downloadEnginesController.handle);
  ipcMain.handle('download:settings', downloadController.manageDownloadSettings);
  ipcMain.handle('font:list', async event => ({ fonts: trustShell(event) ? await listSystemFonts() : [] }));
  ipcMain.handle('browser:state', event => trustShell(event) ? buildStateMessage(true) : null);
  ipcMain.on('browser:action', handle);
  ipcMain.on('page:reader', handleReaderEvent);
  ipcMain.on('password:offer', passwordController.offerPassword);
  ipcMain.handle('password:manage', passwordController.passwordAction);
  ipcMain.handle('password:autofill-list', passwordController.passwordAutofillCandidates);
  ipcMain.handle('password:autofill-fill', passwordController.passwordAutofillCredential);
  ipcMain.handle('browser:clear-data', deleteBrowserData);
  ipcMain.handle('history:manage', historyController.manageHistory);
  ipcMain.handle('translation:settings', translationSettings);
  ipcMain.handle('ai:settings', aiSettings);
  ipcMain.handle('speech:status', speechStatus);
  ipcMain.handle('speech:transcribe', speechTranscribe);
  ipcMain.handle('agent:manage', agentController.manageAgent);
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
    passwordController.init();
  });
});
// 退出时按安全设置清理指定的本地浏览数据，复用“删除浏览数据”的同一套清理逻辑。
async function clearDataOnExit() {
  const settings = security?.settings();
  if (!settings?.clearOnExit || !profile) return;
  const selection = [];
  if (settings.clearCacheOnExit) selection.push('cache');
  if (settings.clearCookiesOnExit) selection.push('sites');
  if (settings.clearHistoryOnExit && historyController.browsingHistory) selection.push('history');
  if (!selection.length) return;
  await clearBrowsingData(selection, profile, historyController.browsingHistory, downloads, closedTabs, null, 0, null);
}

let quitFlushed = false;
app.on('before-quit', event => {
  if (quitFlushed) return;
  quitFlushed = true;
  event.preventDefault();
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, 3000); });
  const tasks = [
    Promise.resolve(agentController.flush()).catch(() => {}),
    clearDataOnExit().catch(() => console.error('Failed to clear browsing data on exit')),
  ];
  Promise.race([Promise.allSettled(tasks), timeout]).finally(() => {
    clearTimeout(timer);
    // A4/P4/A7：退出清理（agent.dispose、provider disposeAll、降级控制器 dispose、lag 采样器停止、浮条销毁）。
    agentController.disposeAgentHost();
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());

module.exports = { buildPageMenu, buildTabMenu, buildBookmarkMenu: bookmarkController.buildBookmarkMenu, buildBookmarkFolderMenu: bookmarkController.buildBookmarkFolderMenu };
