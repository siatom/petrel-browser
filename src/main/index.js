const { app, BrowserWindow, Menu, WebContentsView, clipboard, dialog, ipcMain, nativeImage, nativeTheme, protocol, screen, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { createPrivateSessions } = require('./private-sessions');
const { createDownloads, checkAria2, normalizeAria2Command, resolveAria2Command } = require('./downloads');
const { exportBookmarks, importBookmarks, bookmarkIcon } = require('./bookmark-html');
const { openPasswords, passwordOrigin } = require('./passwords');
const { createIconLoader, trackIconRedirects } = require('./page-icons');
const { syncMissingBookmarkIcons } = require('./bookmark-icon-sync');
const { checkBookmarkLinks, invalidBookmarkKeys } = require('./bookmark-links');
const { clearBrowsingData } = require('./browsing-data');
const { openHistory } = require('./history');
const { openTranslation } = require('./translation');
const { openAI } = require('./ai');
const { menuItem, menuIconDataUrl } = require('./menu-icons');
const { createPageControls } = require('./page-controls');
const { createAddressSuggestions } = require('./address-suggestions');
const { createToolsMenu } = require('./tools-menu');
const { createSiteControls } = require('./site-controls');
const { createAdblockPopup } = require('./adblock-popup');
const { createAdBlock } = require('./adblock');
const { createFullscreenExit } = require('./fullscreen-exit');
const { readerState, canReadPage } = require('./reader');
const { defaultFontSettings, normalizeFontSettings, loadFontSettings, saveFontSettings, fontWebPreferences, cdpFontSizes, cdpFontFamilies } = require('./font-settings');
const { defaultDownloadSettings, normalizeDownloadSettings, loadDownloadSettings, saveDownloadSettings, isDirectory } = require('./download-settings');
const { ancestors, updateBookmarks, mergeBookmarks, syncBookmarkIcons, bookmarkIconOrigins, associateBookmarkIcons } = require('./bookmarks');
const { bookmarkItems, openBookmarkPopup } = require('./bookmark-popup');
const { httpUrl, address } = require('./address');
const { sendDoubao } = require('./doubao');
const { registerInternalProtocol, updateTabLocation } = require('./internal-navigation');
const { initializeRuntime } = require('./app-runtime');
const { createDefaultBrowser, urlsFromCommandLine } = require('./default-browser');
const { createUpdater } = require('./updater');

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

const windowIcon = path.join(__dirname, process.platform === 'win32'
  ? '../../assets/branding/petrel.ico'
  : '../../assets/branding/petrel-icon.png');
const tabBarHeight = 35;
const chromeHeight = tabBarHeight + 46;
const bookmarkBarHeight = 33;
const tabs = new Map();
const closedTabs = [];
const internalPages = new Map([
  ['passwords', '密码'], ['bookmarks', '书签'], ['ai', 'AI'], ['translation', '翻译'],
  ['history', '历史记录'], ['downloads', '下载'], ['settings', '设置'], ['engines', '搜索与AI引擎'],
  ['about', '关于'],
]);
const internalPageIcons = new Map([
  ['passwords', 'key-round'], ['bookmarks', 'bookmark'], ['ai', 'sparkles'], ['translation', 'languages'],
  ['history', 'history'], ['downloads', 'download'], ['settings', 'settings-2'], ['engines', 'send'],
]);
let window;
let profile;
const privateSessions = createPrivateSessions(internalPage, { onSession: session => adBlocker?.attachSession(session) });
let downloads;
let active;
let nextId = 0;
let panel = null;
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
let bookmarkRenaming = false;
let toolsOpen = false;
let pageControls;
let toolsMenu;
let aboutUpdater;
let siteControls;
let adblockPopup;
let adBlocker;
let fullscreenExit;
let fullscreenWatcher;
let addressSuggestions;
let themeMessage = '';
let fontSettings = defaultFontSettings();
let fontSettingsMessage = '';
let downloadSettings = defaultDownloadSettings();
let downloadSettingsMessage = '';
const fontApplyQueues = new WeakMap();
let defaultBrowserService;
let defaultBrowserState = { supported: false, isDefault: false, registered: false, ready: false };
let defaultBrowserMessage = '';
let defaultBrowserOpening = false;
let browsingHistory;
let historyRevision = 0;
let historyMessage = '';
let passwords;
let passwordStatus = '正在读取系统密码库。';
let passwordOffer;
let offerTimer;
let translation;
let ai;
let aiTesting = false;
let translationStatus = '正在读取 AI 与翻译设置。';
const translationRequests = new Map();
let publishTimer;
let lastPublishedBookmarks;
let lastPublishedTopSites;
let lastPublishedTabs = new Map();
let lastPublishedTabOrder = '';
let lastPublishedControls;
let lastPublishedFind;
let topSitesCache;
let topSitesTimer;
let resizeTimer;
let showFallbackTimer;
let windowShown = false;
const prewarmTimers = [];
const emptyTopSites = [];

async function aiSettings(event, action, value) {
  if (!trustShell(event) || panel !== 'ai') return { error: 'AI 设置面板未打开。' };
  if (!ai) return { error: translationStatus };
  try {
    if (action === 'read') return { settings: ai.read() };
    if (action === 'save') return { settings: await ai.save(value) };
    if (action === 'save-provider') return { settings: await ai.saveProvider(value) };
    if (action === 'toggle-provider') return { settings: await ai.setProviderEnabled(value) };
    if (action === 'remove-provider') return { settings: await ai.removeProvider(value) };
    if (action !== 'test') return { error: '无效的 AI 设置操作。' };
    if (aiTesting) return { error: '正在测试连接，请稍候。' };
    aiTesting = true;
    try { return await ai.test(value); }
    finally { aiTesting = false; }
  } catch (error) {
    return { error: error.code ? '无法保存 AI 设置。' : error.message };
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
  if (!trustShell(event) || panel !== 'translation') return { error: '翻译设置面板未打开。' };
  if (!translation) return { error: translationStatus };
  try {
    if (action === 'read') {
      const settings = translation.read() ?? { language: '简体中文', palette: 0 };
      return {
        settings: { ...settings, model: ai?.read()?.translation ?? null },
        providers: aiProviderSummaries(),
      };
    }
    if (action !== 'save') return { error: '无效的翻译设置操作。' };
    if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'model')) {
      if (!ai) throw new Error('AI 设置尚未就绪，请稍后重试。');
      await ai.setTranslation(value.model);
    }
    const settings = await translation.save(value);
    for (const { view } of tabs.values()) view?.webContents.send('translation:palette', settings.palette);
    return {
      settings: { ...settings, model: ai?.read()?.translation ?? null },
      providers: aiProviderSummaries(),
    };
  } catch (error) {
    return { error: error.code ? '无法保存翻译设置。' : error.message };
  }
}

async function translateParagraph(event, text) {
  if (!translationPage(event)) return { error: '请在当前网页中触发翻译。' };
  if (!translation) return { error: translationStatus };
  const id = event.sender.id;
  const pending = translationRequests.get(id) ?? 0;
  if (pending >= 4) return { error: '正在翻译的内容较多，请稍后重试。' };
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
  if (!trustShell(event)) return { error: '无法执行该操作。' };
  if (!aboutUpdater) return { error: '更新服务尚未就绪。' };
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
  if (!trustShell(event) || (panel !== 'downloads' && panel !== 'settings')) return { error: '下载设置未打开。' };
  try {
    if (action === 'read') return { state: await aria2State() };
    if (action === 'check') {
      const command = normalizeAria2Command(value) || aria2Command();
      return { state: await aria2State(command) };
    }
    if (action === 'save') {
      if (typeof value === 'string' && (value.length > 4096 || /[\r\n]/.test(value))) {
        return { error: 'aria2c 路径无效。', state: await aria2State() };
      }
      const next = normalizeAria2Command(value);
      if (next) {
        const check = await checkAria2(next);
        if (!check.available) return { error: check.error, state: await aria2State() };
      }
      saveAria2Path(next);
      return { state: await aria2State() };
    }
    return { error: '无效的 aria2c 设置操作。' };
  } catch {
    return { error: '无法保存 aria2c 设置。' };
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
    downloadSettingsMessage = '无法保存下载设置，请重试。';
    return false;
  }
}

async function manageDownloadSettings(event, action, value) {
  if (!trustShell(event)) return { error: '无法执行该操作。' };
  if (action === 'read') return downloadSettingsPayload();
  if (action === 'save') {
    const source = value && typeof value === 'object' ? value : {};
    const next = { ...downloadSettings };
    if ('ask' in source) next.ask = typeof source.ask === 'boolean' ? source.ask : downloadSettings.ask;
    if ('directory' in source) {
      const directory = normalizeDownloadSettings({ directory: source.directory }).directory;
      if (directory && !isDirectory(directory)) return { error: '所选下载目录不存在或不可用。', ...downloadSettingsPayload() };
      next.directory = directory;
    }
    if (!persistDownloadSettings(next)) return { error: downloadSettingsMessage, ...downloadSettingsPayload() };
    return downloadSettingsPayload();
  }
  if (action === 'choose-directory') {
    let selected = '';
    try {
      const result = await dialog.showOpenDialog(window, {
        title: '选择默认下载目录',
        defaultPath: downloadSettings.directory || app.getPath('downloads'),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths?.length) return { canceled: true, ...downloadSettingsPayload() };
      selected = result.filePaths[0];
    } catch {
      return { error: '无法打开目录选择窗口。', ...downloadSettingsPayload() };
    }
    if (!isDirectory(selected)) return { error: '所选下载目录不存在或不可用。', ...downloadSettingsPayload() };
    if (!persistDownloadSettings({ ...downloadSettings, directory: selected })) {
      return { error: downloadSettingsMessage, ...downloadSettingsPayload() };
    }
    return downloadSettingsPayload();
  }
  return { error: '无效的下载设置操作。' };
}

function offerPassword(event, value) {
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

async function passwordAction(event, action, value) {
  if (!trustShell(event) || !passwords || panel !== 'passwords') return { error: '密码管理当前不可用。' };
  try {
    if (action === 'read') {
      const password = passwords.read(value);
      return password === undefined ? { error: '该密码已被移除。' } : { password };
    }
    if (action === 'save') await passwords.save(value ?? {});
    else if (action === 'remove' && typeof value === 'string') await passwords.remove(value);
    publish();
    return {};
  } catch (error) {
    return { error: error instanceof Error && !error.code ? error.message : '无法保存密码。' };
  }
}



function internalPage(value) {
  const url = URL.parse(value);
  const name = url?.hostname.toLowerCase();
  if (!url || url.protocol !== 'petrel:' || !internalPages.has(name) || url.username || url.password ||
      url.port || !['', '/'].includes(url.pathname) || url.search || url.hash) return null;
  return name;
}

function tabAddress(tab) {
  return tab.panel ? 'petrel://' + tab.panel : tab.error || tab.pendingUrl || (tab.view ? httpUrl(tab.view.webContents.getURL()) : '');
}

function send(channel, data) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, data);
}

function sendDownloads() {
  if (!downloads) return;
  for (const { row } of downloads.values()) {
    if (row.state === 'completed' && row.path) row.missing = !fs.existsSync(row.path);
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
    historyMessage = '无法读取常用网站。';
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

function shallowEqual(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(key => left[key] === right[key]);
}

function tabState(tab) {
  const { id, view, error } = tab;
  const page = view?.webContents;
  const pageUrl = page?.getURL() ?? '';
  const panelOpen = Boolean(tab.panel);
  return {
    id, incognito: tab.incognito, home: tab.home,
    title: internalPages.get(tab.panel) || page?.getTitle() || (pageUrl && pageUrl !== 'about:blank' ? pageUrl : tab.incognito ? '无痕标签页' : '新标签页'),
    favicon: tab.panel ? (tab.panel === 'about' ? '../assets/branding/petrel-icon.png' : menuIconDataUrl(internalPageIcons.get(tab.panel))) : error ? undefined : tab.home ? '../assets/branding/petrel-icon.png' : tab.favicon,
    muted: page ? page.isAudioMuted() : false,
    url: tabAddress(tab) || pageUrl,
    loading: !tab.panel && Boolean(page?.isLoading()),
    error: tab.panel ? '' : error,
    back: panelOpen ? true : page ? page.navigationHistory.canGoBack() : false,
    forward: panelOpen ? tab.panelForward.length > 0 : page ? page.navigationHistory.canGoForward() : false,
    ...readerState(tab),
    adblockCount: tab.adblockCount,
  };
}

function aboutSnapshot() {
  if (aboutUpdater) return aboutUpdater.state();
  return {
    version: app.getVersion(), githubUrl: 'https://github.com/siatom/petrel-browser', autoCheck: true,
    status: 'idle', latestVersion: '', releaseUrl: '', assetName: '', canInstall: false, progress: 0, message: '',
  };
}function buildStateMessage(full = false) {
  const state = [...tabs.values()].map(tabState);
  const offer = passwordOffer && { origin: passwordOffer.origin, username: passwordOffer.username };
  const topSites = currentTopSites();
  const controls = pageControls.state();
  const activeTab = tabs.get(active);
  const find = !panel && activeTab?.findOpen ? { query: activeTab.findQuery, ...activeTab.findResult } : null;
  const message = {
    theme: { mode: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors, message: themeMessage },
    font: { ...fontSettings, message: fontSettingsMessage },
    active, panel, offer,
    bookmarkMessage, bookmarkRevision, bookmarkIconSyncing, bookmarkLinkCheck,
    bookmarkBarVisible: showBookmarkBar(), bookmarkBarMode, toolsOpen, historyRevision, historyMessage,
    defaultBrowser: { ...defaultBrowserState, message: defaultBrowserMessage },
    passwords: panel === 'passwords' ? passwords?.list() ?? [] : [],
    passwordStatus, passwordReady: Boolean(passwords),
    translationStatus,
    about: aboutSnapshot(),
    adblock: adBlocker ? adBlocker.state() : { enabled: true, updating: false, updatedAt: 0, message: '', rules: [], customUrls: [] },
  };
  const order = state.map(tab => tab.id).join(',');
  if (full) {
    message.tabs = state;
    message.pageControls = controls;
    message.find = find;
    lastPublishedTabs = new Map(state.map(tab => [tab.id, tab]));
    lastPublishedTabOrder = order;
    lastPublishedControls = controls;
    lastPublishedFind = find;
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
    if (!shallowEqual(find, lastPublishedFind)) {
      lastPublishedFind = find;
      message.find = find;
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
  send('browser:state', buildStateMessage(true));
  toolsMenu?.update();
  siteControls?.update();
  adblockPopup?.update();
}

function publish() {
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = undefined;
  }
  if (!window || window.isDestroyed()) return;
  send('browser:state', buildStateMessage(false));
  toolsMenu?.update();
  siteControls?.update();
  adblockPopup?.update();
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
    historyMessage = '无法保存浏览历史。';
  }
}

function updateVisitTitle(tab, title) {
  if (!tab.visitId || !title) return;
  try {
    if (browsingHistory.title(tab.visitId, title)) historyRevision++;
  } catch {
    historyMessage = '无法更新浏览历史。';
  }
}

function historySelection(value) {
  if (!Array.isArray(value) || !value.length) return null;
  if (!value.every(id => Number.isSafeInteger(id) && id > 0)) return null;
  return [...new Set(value)];
}

function manageHistory(event, action, value) {
  if (!trustShell(event) || panel !== 'history') return { error: '历史记录面板未打开。' };
  if (!browsingHistory) return { error: '无法读取本地浏览历史。' };
  try {
    if (action === 'list') {
      const { query, offset } = value ?? {};
      if (typeof query !== 'string' || !Number.isSafeInteger(offset) || offset < 0) return { error: '无效的搜索请求。' };
      return browsingHistory.list(query.trim().slice(0, 512), offset);
    }
    if (action === 'clear') browsingHistory.clear();
    else if (action === 'remove-many') {
      const ids = historySelection(value);
      if (!ids) return { error: '无效的历史记录选择。' };
      browsingHistory.removeMany(ids);
    } else if (action === 'open-many') {
      const ids = historySelection(value);
      if (!ids) return { error: '无效的历史记录选择。' };
      const urls = ids.map(id => httpUrl(browsingHistory.url(id))).filter(Boolean);
      if (!urls.length) return { error: '所选记录已被移除。' };
      for (const [index, url] of urls.entries()) createTab(url, index === urls.length - 1);
      return {};
    } else if (Number.isSafeInteger(value) && value > 0) {
      if (action === 'remove') browsingHistory.remove(value);
      if (action === 'open') {
        const url = httpUrl(browsingHistory.url(value));
        if (url) navigate(tabs.get(active), url);
        else return { error: '该记录已被移除。' };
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
    return { error: '无法完成历史记录操作。' };
  }
}

function showBookmarkBar() {
  const tab = tabs.get(active);
  return bookmarkBarMode === 'always' || Boolean(!panel && tab && (tab.home || tab.view?.webContents.getURL() === 'about:blank'));
}

function setBookmarkBarMode(mode) {
  if (!['always', 'home'].includes(mode) || mode === bookmarkBarMode) return;
  const file = path.join(app.getPath('userData'), 'bookmark-bar-mode');
  try {
    fs.writeFileSync(file + '.tmp', mode, 'utf8');
    fs.renameSync(file + '.tmp', file);
    bookmarkBarMode = mode;
    bookmarkMessage = '';
  } catch {
    bookmarkMessage = '无法保存书签栏设置。';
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
      throw new Error('书签格式无效');
    }
    for (const item of saved) {
      if (item.favicon && !bookmarkIcon(item.favicon, undefined, httpUrl)) delete item.favicon;
      if (item.iconUrl && httpUrl(item.iconUrl) !== item.iconUrl) delete item.iconUrl;
    }
    const folders = new Map(saved.filter(item => item.id).map(item => [item.id, item]));
    if (!saved.every(item => ancestors(folders, item.parentId))) throw new Error('书签目录无效');
    bookmarks = saved;
  } catch (error) {
    if (error.code === 'ENOENT') return;
    bookmarkPath = null;
    bookmarkMessage = '无法读取本地书签。';
  }
}

function withCachedIcons(items) {
  try {
    return syncBookmarkIcons(items, browsingHistory, nativeTheme.shouldUseDarkColors);
  } catch {
    historyMessage = '无法读取网站图标。';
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
    bookmarkMessage = '无法保存本地书签。';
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
    bookmarkMessage = '链接检查失败，请重试。';
  } finally {
    bookmarkLinkCheck.checking = false;
    publish();
  }
}

async function syncBookmarkFavicons() {
  if (bookmarkIconSyncing) return;
  if (!bookmarkPath) {
    bookmarkMessage = '书签存储不可用。';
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
        ? '已更新 ' + updated + ' 个图标' + (failed ? '，' + failed + ' 个网址未获取到图标。' : '。')
        : '所有书签均已有图标。'),
      loadIcon: url => iconLoader.loadPageIcon(url, dark),
      onProgress: (completed, total) => {
        bookmarkMessage = '正在同步图标（' + completed + '/' + total + '）';
        publish();
      },
      concurrency: 4,
    });
  } catch {
    bookmarkMessage = '同步图标失败，请重试。';
  } finally {
    bookmarkIconSyncing = false;
    publish();
  }
}

async function exchangeBookmarks(action) {
  const filters = [{ name: 'HTML 书签', extensions: ['html', 'htm'] }];
  try {
    if (action === 'bookmark-import') {
      const result = await dialog.showOpenDialog(window, {
        title: '导入书签', defaultPath: app.getPath('downloads'), filters, properties: ['openFile'],
      });
      if (result.canceled) return;
      if (!bookmarkPath) throw new Error('书签存储不可用。');
      const file = result.filePaths[0];
      if ((await fs.promises.stat(file)).size > 8 * 1024 * 1024) throw new Error('书签文件过大');
      const incoming = await importBookmarks(await fs.promises.readFile(file, 'utf8'), httpUrl);
      const merged = mergeBookmarks(bookmarks, incoming);
      const additions = merged.slice(bookmarks.length);
      if (additions.length) {
        const folders = additions.filter(item => item.id).length;
        const pages = additions.length - folders;
        const summary = [pages && pages + ' 个书签', folders && folders + ' 个文件夹'].filter(Boolean).join('、');
        saveBookmarks(withCachedIcons(merged), '已导入 ' + summary + '。');
        return;
      }
      bookmarkMessage = incoming.length ? '书签均已存在。' : '文件中没有可导入的网页书签。';
    } else {
      const result = await dialog.showSaveDialog(window, {
        title: '导出书签', defaultPath: path.join(app.getPath('downloads'), 'petrel-bookmarks.html'), filters,
      });
      if (result.canceled) return;
      await fs.promises.writeFile(result.filePath, exportBookmarks(bookmarks), 'utf8');
      bookmarkMessage = '书签已导出。';
    }
  } catch {
    bookmarkMessage = action === 'bookmark-import' ? '无法导入该书签文件。' : '无法导出书签文件。';
  }
  publish();
}

function toggleBookmark(tab) {
  const page = tab?.view?.webContents;
  const url = tab && !tab.panel && !tab.error && httpUrl(page.getURL());
  if (!url) return;
  const existing = bookmarks.some(item => item.url === url);
  if (existing) saveBookmarks(bookmarks.filter(item => item.url !== url));
  else {
    const favicon = tab.favicon;
    saveBookmarks([{ url, title: page.getTitle() || url, ...(favicon && { favicon }) }, ...bookmarks]);
  }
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
      historyMessage = '无法缓存网站图标。';
    }
  }
  tab.favicon = favicon;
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

function buildBookmarkFolderMenu(id, icons, start) {
  const children = new Map();
  for (const item of bookmarks) {
    if (!children.has(item.parentId)) children.set(item.parentId, []);
    children.get(item.parentId).push(item);
  }
  function items(parent) {
    const entries = children.get(parent) ?? [];
    if (!entries.length) return [{ label: '空文件夹', enabled: false }];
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

function layout() {
  if (!window || window.isDestroyed()) return;
  const [width, height] = window.getContentSize();
  const top = window.isFullScreen() ? 0 : chromeHeight + (passwordOffer ? 48 : 0) + (showBookmarkBar() ? bookmarkBarHeight : 1) + (!panel && tabs.get(active)?.findOpen ? 44 : 0);
  for (const tab of tabs.values()) {
    const { id, view, home, error } = tab;
    if (!view) continue;
    const visible = id === active && !panel && !home && !error && (tab.hasContent || !tab.pendingUrl);
    view.setVisible(visible);
    if (visible) view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) });
  }
}

function select(id) {
  if (!tabs.has(id)) return;
  addressSuggestions.close('dismiss');
  if (active !== id) clearOffer();
  active = id;
  panel = tabs.get(id).panel ?? null;
  layout();
  const tab = tabs.get(id);
  if (!panel && !tab.home && !tab.error && tab.view) tab.view.webContents.focus();
  else window.webContents.focus();
  publish();
}

function navigate(tab, url) {
  if (!tab || !url) return;
  addressSuggestions.close('dismiss');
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
  tab.error = '';
  tab.pendingUrl = url;
  if (tab.id === active) panel = null;
  if (wasPanel || wasError || !tab.view) ensureView(tab);
  layout();
  tab.view.webContents.focus();
  const loaded = tab.view.webContents.loadURL(url);
  loaded.catch(() => {});
  publish();
  return loaded;
}

function disposeTab(tab) {
  if (tab.iconTimer) {
    clearTimeout(tab.iconTimer);
    tab.iconTimer = undefined;
  }
  if (tab.view) tab.view.webContents.close();
  if (tab.incognito) privateSessions.release().catch(() => console.error('无痕会话清理失败'));
}

function close(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  const ids = [...tabs.keys()];
  if (!tab.incognito) closedTabs.push({
    closedAt: Date.now(), url: tabAddress(tab), index: ids.indexOf(id),
    muted: tab.view ? tab.view.webContents.isAudioMuted() : false,
  });
  if (closedTabs.length > 25) closedTabs.shift();
  tabs.delete(id);
  if (tab.view) window.contentView.removeChildView(tab.view);
  disposeTab(tab);
  if (!tabs.size) createTab();
  else if (active === id) select(ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1]);
  else publish();
}

function restoreTab() {
  const saved = closedTabs.pop();
  if (!saved) return;
  const tab = createTab(saved.url, true, false);
  if (tab.view) tab.view.webContents.setAudioMuted(saved.muted);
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

function openFind() {
  const tab = tabs.get(active);
  if (!tab || tab.home || tab.error || panel || !tab.view) return;
  tab.findOpen = true;
  layout();
  publish();
  window.webContents.focus();
  send('browser:find-focus');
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
  if (!tab?.findOpen || !tab.view) return;
  tab.findOpen = false;
  tab.view.webContents.stopFindInPage('clearSelection');
  layout();
  publish();
  tab.view.webContents.focus();
}

function privateTabItem() {
  return menuItem('ghost', {
    id: 'tab-private', label: '新建无痕标签页', accelerator: 'CommandOrControl+Shift+N',
    click: () => createTab(undefined, true, true),
  });
}

function buildTabMenu(id) {
  const tab = tabs.get(id);
  const entries = [
    menuItem('panel-top', { id: 'tab-new', label: '新建标签页', accelerator: 'CommandOrControl+T', click: () => createTab() }),
    privateTabItem(),
    menuItem('undo-2', { id: 'tab-restore', label: '重新打开关闭的标签页', accelerator: 'CommandOrControl+Shift+T', enabled: closedTabs.length > 0, click: restoreTab }),
  ];
  if (!tab) return Menu.buildFromTemplate(entries);
  const ids = [...tabs.keys()];
  const right = ids.slice(ids.indexOf(id) + 1);
  const page = tab.view?.webContents;
  const muted = page ? page.isAudioMuted() : false;
  return Menu.buildFromTemplate([
    ...entries, { type: 'separator' },
    menuItem('rotate-cw', { id: 'tab-reload', label: '重新加载', accelerator: 'CommandOrControl+R', enabled: !tab.home && !tab.panel, click: () => reloadTab(tab, false) }),
    menuItem('copy', { id: 'tab-duplicate', label: '复制标签页', click: () => createTab(tabAddress(tab), true, tab.incognito) }),
    menuItem(muted ? 'volume-2' : 'volume-x', {
      id: 'tab-mute', label: muted ? '取消标签页静音' : '标签页静音',
      click: () => {
        if (!tabs.has(id) || !tab.view) return;
        tab.view.webContents.setAudioMuted(!tab.view.webContents.isAudioMuted());
        publish();
      },
    }),
    { type: 'separator' },
    menuItem('x', { id: 'tab-close', label: '关闭标签页', accelerator: 'CommandOrControl+W', click: () => close(id) }),
    menuItem('copy-x', { id: 'tab-close-others', label: '关闭其他标签页', enabled: ids.length > 1, click: () => {
      select(id);
      for (const other of ids.filter(value => value !== id)) close(other);
    } }),
    menuItem('panel-right-close', { id: 'tab-close-right', label: '关闭右侧标签页', enabled: right.length > 0, click: () => {
      for (const other of right) close(other);
    } }),
  ]);
}

function bookmarkCommand(action, item) {
  togglePanel('bookmarks', true);
  send('browser:bookmark-command', { action, key: item?.id ?? item?.url, parentId: item?.id ?? item?.parentId });
}

function buildBookmarkMenu(key, onRename, onDelete) {
  const item = bookmarks.find(entry => (entry.id ?? entry.url) === key);
  const folders = new Map(bookmarks.filter(entry => entry.id).map(entry => [entry.id, entry]));
  const pages = item?.url ? [item] : bookmarks.filter(entry => entry.url && (!item || ancestors(folders, entry.parentId)?.some(folder => folder.id === item.id)));
  const entries = [];
  if (pages.length) entries.push(menuItem('external-link', {
    id: 'bookmark-open-new', label: item?.url ? '在新标签页中打开' : '在新标签页中打开全部书签',
    click: () => { for (const page of pages) createTab(page.url, false); },
  }));
  if (item?.url) entries.push(
    menuItem('panel-top', { id: 'bookmark-open-current', label: '在当前标签页中打开', click: () => navigate(tabs.get(active), item.url) }),
    menuItem('link', { id: 'bookmark-copy', label: '复制书签地址', click: () => clipboard.writeText(item.url) }),
  );
  if (item && entries.length) entries.push({ type: 'separator' });
  if (item) entries.push(
    menuItem('pencil', { id: 'bookmark-rename', label: '重命名', click: () => onRename?.(item) }),
    ...(item.url ? [menuItem('file-pen-line', { id: 'bookmark-edit', label: '编辑书签', click: () => bookmarkCommand('edit', item) })] : []),
    menuItem('folder-input', { id: 'bookmark-move', label: '移动', click: () => bookmarkCommand('move', item) }),
    menuItem('trash-2', { id: 'bookmark-delete', label: '删除', click: () => { deleteBookmark(item); onDelete?.(item); } }),
  );
  if (entries.length) entries.push({ type: 'separator' });
  entries.push(
    menuItem('bookmark-plus', { id: 'bookmark-add-current', label: '收藏当前网页', enabled: Boolean(httpUrl(tabs.get(active)?.view?.webContents.getURL())), click: () => {
      const tab = tabs.get(active);
      const page = tab?.view?.webContents;
      const url = httpUrl(page?.getURL());
      if (!url) return;
      const existing = bookmarks.find(entry => entry.url === url);
      if (existing) bookmarkCommand('edit', existing);
      else saveBookmarks([{ url, title: page.getTitle() || url, favicon: tab.favicon, parentId: item?.id ?? item?.parentId }, ...bookmarks]);
    } }),
    menuItem('folder-plus', { id: 'bookmark-folder-new', label: '新建文件夹', click: () => bookmarkCommand('folder', item) }),
    { type: 'separator' },
    menuItem('library', { id: 'bookmark-manager', label: '管理书签', accelerator: 'CommandOrControl+Shift+O', click: () => togglePanel('bookmarks', true) }),
    {
      id: 'bookmark-bar-toggle', label: '始终显示书签栏', type: 'checkbox', checked: bookmarkBarMode === 'always',
      accelerator: 'CommandOrControl+Shift+B', registerAccelerator: false,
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
  let rename;
  const menu = buildBookmarkMenu(value?.key, item => { rename = item; });
  popupMenu(menu, value, () => {
    if (!rename || window.isDestroyed()) return;
    bookmarkRenaming = true;
    window.webContents.focus();
    send('browser:bookmark-command', { action: 'rename', key: rename.id ?? rename.url });
  });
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
      buildBookmarkMenu(key, item => { renameKey = item.id ?? item.url; }, () => { deleted = true; }).popup({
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
  if (!isMac) window.setTitleBarOverlay({ color: dark ? '#171d1a' : '#eae9e1', symbolColor: dark ? '#e4ebe4' : '#353c32' });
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
    themeMessage = '无法保存主题设置，请重试。';
  }
  applyTheme();
}

function applyFontSettingsToPage(page) {
  if (!page || page.isDestroyed()) return;
  const previous = fontApplyQueues.get(page) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    if (page.isDestroyed()) return;
    try {
      if (!page.debugger.isAttached()) page.debugger.attach('1.3');
      await page.debugger.sendCommand('Page.setFontSizes', { fontSizes: cdpFontSizes(fontSettings) });
      await page.debugger.sendCommand('Page.setFontFamilies', { fontFamilies: cdpFontFamilies(fontSettings) });
    } catch {} finally {
      if (!page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach();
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
    fontSettingsMessage = '无法保存字体设置，请重试。';
  }
  fontSettings = next;
  for (const { view } of tabs.values()) {
    if (view) void applyFontSettingsToPage(view.webContents);
  }
  publish();
}

function buildThemeMenu() {
  return Menu.buildFromTemplate([
    ['system', '跟随系统'], ['light', '浅色'], ['dark', '深色'],
  ].map(([mode, label]) => ({ id: 'theme-' + mode, label, type: 'radio', checked: nativeTheme.themeSource === mode, click: () => setTheme(mode) })));
}

let defaultBrowserCheck = 0;
let defaultBrowserCheckedAt = 0;
const defaultBrowserRefreshInterval = 30000;
async function refreshDefaultBrowser(force = false) {
  const service = defaultBrowserService;
  if (!service) return;
  if (!force && defaultBrowserState.ready && Date.now() - defaultBrowserCheckedAt < defaultBrowserRefreshInterval) return;
  const check = ++defaultBrowserCheck;
  let status;
  try {
    status = await service.status();
  } catch {
    status = { supported: service.supported, isDefault: false, registered: false };
  }
  if (check !== defaultBrowserCheck || service !== defaultBrowserService) return;
  defaultBrowserState = { ...status, ready: true };
  defaultBrowserCheckedAt = Date.now();
  if (defaultBrowserState.isDefault) defaultBrowserMessage = '';
  publish();
}

function syncDefaultBrowser() {
  if (!defaultBrowserService || panel !== 'settings') return;
  void refreshDefaultBrowser();
}

async function requestDefaultBrowser() {
  if (!defaultBrowserService || defaultBrowserOpening) return;
  if (!defaultBrowserService.supported) {
    defaultBrowserMessage = '当前系统不支持设置默认浏览器。';
    publish();
    return;
  }
  defaultBrowserOpening = true;
  try {
    await defaultBrowserService.register();
  } catch {
    defaultBrowserOpening = false;
    defaultBrowserMessage = '无法注册默认浏览器，请重试或检查系统权限。';
    publish();
    return;
  }
  await refreshDefaultBrowser(true);
  defaultBrowserMessage = '已将 Petrel 注册到系统。请在打开的 Windows“默认应用”设置中将 Petrel 设为默认浏览器。';
  publish();
  try {
    await defaultBrowserService.openSettings();
  } catch {
    defaultBrowserMessage = '无法打开 Windows“默认应用”设置，请手动打开设置并将 Petrel 设为默认浏览器。';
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
  const child = new BrowserWindow({
    parent: window, modal: true, show: false, width: 516, height: origin ? 554 : 574, useContentSize: true,
    icon: windowIcon,
    resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true,
    title: origin ? '删除当前网站的浏览数据' : '删除浏览数据',
    webPreferences: { sandbox: true, preload: path.join(__dirname, '../preload/shell.js') },
  });
  dataWindow = child;
  child.setMenu(null);
  child.on('close', event => { if (clearingData) event.preventDefault(); });
  child.once('closed', () => {
    dataWindow = null;
    dataTarget = null;
  });
  child.once('ready-to-show', () => child.show());
  const url = new URL(window.webContents.getURL());
  url.searchParams.set('dataDialog', origin ?? '');
  url.searchParams.set('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  child.loadURL(url.href).catch(() => { if (!child.isDestroyed()) child.destroy(); });
}

function trustDataDialog(event) {
  return dataWindow && event.sender === dataWindow.webContents && event.senderFrame === event.sender.mainFrame;
}

async function deleteBrowserData(event, selection, minutes) {
  if (!trustDataDialog(event) || clearingData) return { error: '当前无法删除浏览数据。' };
  const target = dataTarget;
  const matchesTarget = () => active === target.id && currentSite() === target.origin;
  if (target && !matchesTarget()) return { error: '当前网站已变化，请取消后重新打开。' };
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
    return { error: '部分数据可能未删除，请重试。' };
  } finally {
    clearingData = false;
  }
}

function togglePanel(name, open = panel !== name) {
  addressSuggestions.close('dismiss');
  const tab = tabs.get(active);
  if (!tab) return;
  if (open) {
    if (!internalPages.has(name)) return;
    if (name === 'settings') void refreshDefaultBrowser();
    if (tab.panel === name) return;
    if (tab.panel) {
      tab.panelHistory.push(tab.panel);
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
  if (!tab.panel) return;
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

function toggleReader() {
  const tab = tabs.get(active);
  const page = tab?.view?.webContents;
  if (!page || !canReadPage(tab, page, panel) || tab.readerAvailable === false) return;
  if (tab.readerActive) {
    tab.readerActive = false;
    page.send('reader:command', { action: 'close' });
    publish();
  } else {
    page.send('reader:command', { action: 'open', options: { dark: nativeTheme.shouldUseDarkColors } });
  }
}

function runToolsAction(id) {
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
  toolsMenu.open({ x: width - 13 - 300, y: chromeHeight - 2 });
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
  schedulePublish();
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
    ...(adblock.customUrls.length ? [adblock.customUrls.length + ' 个自定义规则'] : []),
  ] : [];
  return {
    host: URL.parse(url)?.host ?? url,
    url,
    count: tab.adblockCount,
    domainCount: new Set(items.map(item => item.host)).size,
    items: items.slice(0, 120),
    rulesLabel: ruleNames.join('、'),
    dark: nativeTheme.shouldUseDarkColors,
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
  if (!window || window.isDestroyed() || !window.isFullScreen()) {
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
  fullscreenWatcher = setInterval(updateFullscreenExit, 60);
}

function stopFullscreenWatch() {
  clearInterval(fullscreenWatcher);
  fullscreenWatcher = undefined;
}

function shortcuts(event, input) {
  if (input.type !== 'keyDown') return;
  const key = input.key.toLowerCase();
  if (dataWindow) return;
  if ((input.control || input.meta) && input.shift && !input.alt && (key === 'delete' || (isMac && key === 'backspace'))) {
    event.preventDefault();
    openDataDialog(null);
    return;
  }
  if (bookmarkRenaming && key === 'escape') return;
  if (addressSuggestions.handleEscape(event, input)) return;
  if (pageControls.shortcut(event, input)) return;
  const control = input.control || input.meta;
  const page = tabs.get(active)?.view?.webContents;
  const plainControl = control && !input.alt && !input.shift;
  if (plainControl && key === 'f') {
    openFind();
  } else if (plainControl && key === ',') {
    togglePanel('settings', true);
  } else if ((!control && !input.alt && key === 'f3') || (control && !input.alt && key === 'g')) {
    const tab = tabs.get(active);
    if (!tab?.findOpen) openFind();
    else findInTab(tab.findQuery, !input.shift, true);
  } else if (control && !input.alt && input.shift && key === 'n') {
    createTab(undefined, true, true);
  } else if (control && !input.alt && input.shift && key === 't') {
    restoreTab();
  } else if (control && !input.alt && (key === 'tab' || (!input.shift && ['pageup', 'pagedown'].includes(key)))) {
    const ids = [...tabs.keys()];
    const direction = input.shift || key === 'pageup' ? -1 : 1;
    select(ids[(ids.indexOf(active) + direction + ids.length) % ids.length]);
  } else if (plainControl && /^[1-9]$/.test(key)) {
    const ids = [...tabs.keys()];
    select(key === '9' ? ids.at(-1) : ids[Number(key) - 1]);
  } else if (!control && !input.alt && !input.shift && key === 'f9') {
    toggleReader();
  } else if ((plainControl && key === 'l') || (!isMac && input.alt && !control && !input.shift && key === 'd') || (!control && !input.alt && !input.shift && key === 'f6')) {
    window.webContents.focus();
    send('browser:focus');
  } else if (plainControl && key === 't') {
    createTab();
  } else if ((plainControl && key === 'w') || (plainControl && key === 'f4')) {
    close(active);
  } else if (plainControl && key === 'j') {
    togglePanel('downloads');
  } else if (plainControl && (isMac ? key === 'y' : key === 'h')) {
    togglePanel('history');
  } else if (plainControl && key === 'd') {
    toggleBookmark(tabs.get(active));
  } else if (control && !input.alt && input.shift && key === 'o') {
    togglePanel('bookmarks');
  } else if (control && !input.alt && input.shift && key === 'p') {
    togglePanel('passwords');
  } else if (control && !input.alt && input.shift && key === 'a') {
    togglePanel('ai');
  } else if (control && !input.alt && input.shift && key === 'y') {
    toggleTranslation();
  } else if (control && !input.alt && input.shift && key === 'e') {
    togglePanel('engines');
  } else if (control && !input.alt && input.shift && key === 'b') {
    setBookmarkBarMode(bookmarkBarMode === 'always' ? 'home' : 'always');
  } else if (isMac ? (!control && !input.alt && !input.shift && key === 'f10') : (input.alt && !control && !input.shift && key === 'f')) {
    openToolsMenu();
  } else if ((control && !input.alt && key === 'r') || (!input.alt && key === 'f5')) {
    reloadTab(tabs.get(active), Boolean(input.shift || (control && key === 'f5')));
  } else if (!control && !input.alt && !input.shift && key === 'escape') {
    if (panel) togglePanel(panel, false);
    else if (tabs.get(active)?.findOpen) closeFind();
    else if (tabs.get(active)?.readerActive) {
      tabs.get(active).readerActive = false;
      page?.send('reader:command', { action: 'close' });
      publish();
    } else if (page?.isLoading()) page.stop();
    else return;
  } else if (((!isMac && input.alt && !control && !input.shift && key === 'arrowleft') ||
      (isMac && input.meta && !input.alt && !input.shift && key === '[')) && (panel || page?.navigationHistory.canGoBack())) {
    const tab = tabs.get(active);
    if (tab?.panel) panelBack(tab);
    else page.navigationHistory.goBack();
  } else if (((!isMac && input.alt && !control && !input.shift && key === 'arrowright') ||
      (isMac && input.meta && !input.alt && !input.shift && key === ']')) && (panel ? Boolean(tabs.get(active)?.panelForward.length) : page?.navigationHistory.canGoForward())) {
    const tab = tabs.get(active);
    if (tab?.panel) panelForward(tab);
    else page.navigationHistory.goForward();
  } else return;
  event.preventDefault();
}

function buildPageMenu(page, params) {
  const incognito = page.session !== profile;
  const { editFlags, frame, hasImageContents, isEditable, linkURL, mediaFlags, mediaType, selectionText, srcURL, x, y } = params;
  const link = httpUrl(linkURL);
  const source = httpUrl(srcURL);
  const selected = selectionText.trim();
  const mediaLabel = { image: '图片', video: '视频', audio: '音频' }[mediaType];
  const playable = mediaType === 'video' || mediaType === 'audio';
  const sourceItems = mediaLabel && source ? [
    menuItem('external-link', { label: '在新标签页中打开' + mediaLabel, click: () => createTab(source, false, incognito) }),
    menuItem('link', { label: '复制' + mediaLabel + '地址', click: () => clipboard.writeText(source) }),
    ...(!playable || mediaFlags.canSave ? [
      menuItem('download', { label: mediaLabel + '另存为…', click: () => page.downloadURL(source) }),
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
      menuItem('external-link', { label: '在新标签页中打开链接', click: () => createTab(link, false, incognito) }),
      menuItem('link', { label: '复制链接地址', click: () => clipboard.writeText(link) }),
      menuItem('download', { label: '链接另存为…', click: () => page.downloadURL(link) }),
    ],
    mediaType === 'image' && [
      menuItem('image', { label: '复制图片', enabled: hasImageContents, click: () => page.copyImageAt(x, y) }),
      ...sourceItems,
    ],
    playable && [
      menuItem(mediaFlags.isPaused ? 'play' : 'pause', {
        label: (mediaFlags.isPaused ? '播放' : '暂停') + mediaLabel,
        enabled: Boolean(frame) && !mediaFlags.inError,
        click: () => mediaAction(media => media.paused ? media.play() : media.pause()),
      }),
      menuItem(mediaFlags.isMuted ? 'volume-2' : 'volume-x', {
        label: mediaFlags.isMuted ? '取消静音' : '静音',
        enabled: Boolean(frame) && mediaFlags.hasAudio,
        click: () => mediaAction(media => { media.muted = !media.muted; }),
      }),
      menuItem('repeat', {
        label: '循环播放', type: 'checkbox', checked: mediaFlags.isLooping, enabled: Boolean(frame),
        click: () => mediaAction(media => { media.loop = !media.loop; }),
      }),
      ...sourceItems,
    ],
    isEditable && [
      menuItem('undo-2', { label: '撤销', accelerator: 'CommandOrControl+Z', role: 'undo', enabled: editFlags.canUndo }),
      menuItem('redo-2', { label: '重做', accelerator: process.platform === 'win32' ? 'Ctrl+Y' : 'CommandOrControl+Shift+Z', role: 'redo', enabled: editFlags.canRedo }),
      { type: 'separator' },
      menuItem('scissors', { label: '剪切', accelerator: 'CommandOrControl+X', role: 'cut', enabled: editFlags.canCut }),
      menuItem('copy', { label: '复制', accelerator: 'CommandOrControl+C', role: 'copy', enabled: editFlags.canCopy }),
      menuItem('clipboard', { label: '粘贴', accelerator: 'CommandOrControl+V', role: 'paste', enabled: editFlags.canPaste }),
      menuItem('text-cursor-input', { label: '全选', accelerator: 'CommandOrControl+A', role: 'selectAll', enabled: editFlags.canSelectAll }),
    ],
    !isEditable && selected && [
      menuItem('copy', { label: '复制选中文字', accelerator: 'CommandOrControl+C', role: 'copy', enabled: editFlags.canCopy }),
      menuItem('search', { label: '在新标签页中搜索选中文字', click: () => createTab('https://www.google.com/search?q=' + encodeURIComponent(selected), false, incognito) }),
    ],
    !isEditable && !selected && !link && !mediaLabel && [
      menuItem('arrow-left', { label: '后退', accelerator: isMac ? 'Command+[' : 'Alt+Left', enabled: history.canGoBack(), click: () => history.goBack() }),
      menuItem('arrow-right', { label: '前进', accelerator: isMac ? 'Command+]' : 'Alt+Right', enabled: history.canGoForward(), click: () => history.goForward() }),
      menuItem('rotate-cw', { label: '重新加载', accelerator: 'CommandOrControl+R', click: () => page.reload() }),
    ],
  ].filter(Boolean);

  const items = groups.flatMap((group, index) => index ? [{ type: 'separator' }, ...group] : group);
  if (items.length) items.push({ type: 'separator' });
  items.push(menuItem('search', { id: 'inspect', label: '检查', click: () => {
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
    },
  });
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1d2320' : '#f5f4ee');
  tab.view = view;
  window.contentView.addChildView(view);
  const page = view.webContents;
  pageControls.observe(page);
  page.on('dom-ready', () => {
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
  page.setWindowOpenHandler(({ url, disposition }) => {
    const target = httpUrl(url);
    if (target) createTab(target, disposition !== 'background-tab', tab.incognito);
    return { action: 'deny' };
  });
  page.on('will-navigate', (event, url) => { if (!httpUrl(url) && !internalPage(url)) event.preventDefault(); });
  page.on('will-redirect', (event, url) => { if (!httpUrl(url) && !internalPage(url)) event.preventDefault(); });
  page.on('before-input-event', shortcuts);
  page.on('found-in-page', (_event, result) => {
    if (!tab.findOpen || !tab.findQuery) return;
    tab.findResult = { activeMatchOrdinal: result.matches ? result.activeMatchOrdinal : 0, matches: result.matches };
    if (tab.id === active) schedulePublish();
  });
  page.on('did-start-loading', schedulePublish);
  page.on('did-stop-loading', () => {
    tab.skipVisitUrl = null;
    tab.pendingUrl = '';
    if (!tab.hasContent && !httpUrl(page.getURL())) tab.home = true;
    layout();
    schedulePublish();
  });
  page.on('did-start-navigation', (_event, target, sameDocument, mainFrame) => {
    if (!mainFrame || sameDocument) return;
    tab.readerActive = false;
    tab.readerAvailable = undefined;
    tab.adblockCount = 0;
    tab.adblockItems.clear();
    tab.findResult = { activeMatchOrdinal: 0, matches: 0 };
    tab.pendingUrl = httpUrl(target) || '';
    schedulePublish();
  });
  page.on('did-redirect-navigation', (_event, target, _sameDocument, mainFrame) => {
    if (!mainFrame) return;
    tab.pendingUrl = httpUrl(target) || '';
    schedulePublish();
  });
  page.on('did-navigate', (_event, target) => {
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
        historyMessage = '无法读取网站图标。';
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
    if (tab.readerActive) {
      tab.readerActive = false;
      tab.readerAvailable = undefined;
      page.send('reader:command', { action: 'close' });
    }
    recordVisit(tab, target);
    updateVisitTitle(tab, page.getTitle());
    schedulePublish();
  });
  page.on('page-title-updated', (_event, title) => {
    updateVisitTitle(tab, title);
    schedulePublish();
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
      historyMessage = '无法缓存网站图标。';
    }
  });
  page.on('did-finish-load', () => {
    if (tab.findOpen && tab.findQuery) page.findInPage(tab.findQuery, { forward: true, findNext: true });
    updateVisitTitle(tab, page.getTitle());
    schedulePublish();
    if (!tab.iconRequest) void refreshPageIcon(tab, tab.iconSources?.sources ?? []);
  });
  page.on('page-favicon-updated', (_event, sources) => {
    if (sources.length && !tab.iconSources?.sources.length) void refreshPageIcon(tab, sources);
  });
  page.on('destroyed', () => {
    tab.iconRequest = undefined;
    if (tab.iconTimer) {
      clearTimeout(tab.iconTimer);
      tab.iconTimer = undefined;
    }
  });
  function showLoadError(target) {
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
    showLoadError(target);
  });
  page.on('render-process-gone', () => {
    showLoadError(page.getURL() || '网页进程已退出');
  });

  return view;
}

function createTab(url, foreground = true, incognito = Boolean(url && tabs.get(active)?.incognito)) {
  const id = ++nextId;
  const tab = {
    id, view: null, incognito, session: incognito ? privateSessions.acquire() : profile, home: !url, hasContent: false,
    error: '', pendingUrl: httpUrl(url) || '', findOpen: false, findQuery: '',
    panelHistory: [], panelForward: [],
    findResult: { activeMatchOrdinal: 0, matches: 0 }, readerActive: false, readerAvailable: undefined,
    adblockCount: 0, adblockItems: new Map(),
  };
  tabs.set(id, tab);
  const internal = Boolean(url && /^petrel:/i.test(url));
  if (url && !internal) ensureView(tab);
  if (foreground) select(id);
  if (url) {
    if (internal) {
      navigate(tab, url);
      return tab;
    }
    layout();
    tab.view.webContents.loadURL(url).catch(() => {});
    publish();
  }
  return tab;
}

function handleReaderEvent(event, payload) {
  if (!payload || typeof payload !== 'object') return;
  const tab = [...tabs.values()].find(item => item.view?.webContents === event.sender);
  if (!tab || event.senderFrame !== event.sender.mainFrame) return;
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
    case 'ready':
      publishFull();
      showMainWindow();
      break;
    case 'theme-menu': popupMenu(buildThemeMenu(), value); break;
    case 'theme-set': setTheme(value); break;
    case 'font-set': setFontSettings(value); break;
    case 'new': createTab(); break;
    case 'close': close(value); break;
    case 'select': select(value); break;
    case 'find': findInTab(value?.query, value?.forward !== false, value?.next === true); break;
    case 'find-close': closeFind(); break;
    case 'tab-context-menu': popupMenu(buildTabMenu(value?.id), value); break;
    case 'bookmark-context-menu': showBookmarkContextMenu(value); break;
    case 'site-controls': openSiteControls(value); break;
    case 'adblock-popup': openAdblockPopup(value); break;
    case 'adblock-toggle': {
      const enabled = value === true;
      if (!enabled) {
        for (const item of tabs.values()) {
          item.adblockCount = 0;
          item.adblockItems.clear();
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
    case 'history': togglePanel('history'); break;
    case 'bookmark-bar-mode': if (typeof value === 'string') setBookmarkBarMode(value); break;
    case 'default-browser-set': void requestDefaultBrowser(); break;
    case 'ai': togglePanel('ai'); break;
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
          passwordStatus = '密码已保存。';
          publish();
        }).catch(() => {
          passwordStatus = '无法保存密码。';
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
      saveBookmarks(next, '已清除 ' + keys.length + ' 个失效链接。');
      break;
    }
    case 'bookmark-toggle': toggleBookmark(tab); break;
    case 'reader-toggle': toggleReader(); break;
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
    case 'downloads-sync': sendDownloads(); break;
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
      if (row?.url) clipboard.writeText(row.url);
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
    [800, () => siteControls?.prewarm()],
    [1050, () => fullscreenExit?.prewarm()],
    [1300, () => adblockPopup?.prewarm()],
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

app.whenReady().then(() => {
  if (!primaryInstance) return;
  if (process.platform === 'win32') app.setAppUserModelId('com.petrel.browser');
  if (isMac) Menu.setApplicationMenu(buildApplicationMenu());
  try {
    const saved = fs.readFileSync(path.join(app.getPath('userData'), 'theme-mode'), 'utf8');
    nativeTheme.themeSource = ['system', 'light', 'dark'].includes(saved) ? saved : 'system';
  } catch (error) {
    nativeTheme.themeSource = 'system';
    if (error.code !== 'ENOENT') themeMessage = '无法读取主题设置，请重新选择。';
  }
  const savedFonts = loadFontSettings(path.join(app.getPath('userData'), 'font-settings.json'));
  fontSettings = savedFonts.settings;
  fontSettingsMessage = savedFonts.message;
  const savedDownloads = loadDownloadSettings(path.join(app.getPath('userData'), 'download-settings.json'));
  downloadSettings = savedDownloads.settings;
  downloadSettingsMessage = savedDownloads.message;
  defaultBrowserService = createDefaultBrowser({
    execPath: process.execPath,
    appPath: app.isPackaged ? null : app.getAppPath(),
    development: !app.isPackaged && process.argv.includes('--dev'),
    openSettings: uri => shell.openExternal(uri),
  });
  loadBookmarks();
  loadAria2Path();
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    browsingHistory = openHistory(path.join(app.getPath('userData'), 'history.sqlite'));
  } catch {
    historyMessage = '无法读取本地浏览历史。';
  }
  try {
    const savedMode = fs.readFileSync(path.join(app.getPath('userData'), 'bookmark-bar-mode'), 'utf8');
    if (['always', 'home'].includes(savedMode)) bookmarkBarMode = savedMode;
  } catch (error) {
    if (error.code !== 'ENOENT') bookmarkMessage = '无法读取书签栏设置。';
  }
  profile = session.fromPartition('persist:petrel');
  registerInternalProtocol(profile, internalPage);
  iconDark = nativeTheme.shouldUseDarkColors;
  iconLoader = createIconLoader(profile, httpUrl);
  profile.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, '../preload/icon.js'), matches: ['http://*/*', 'https://*/*'] });
  profile.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, '../preload/translation.js'), matches: ['http://*/*', 'https://*/*'] });
  profile.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, '../preload/reader.js'), matches: ['http://*/*', 'https://*/*'] });
  profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  profile.setPermissionCheckHandler(() => false);
  adBlocker = createAdBlock({
    cacheFile: path.join(app.getPath('userData'), 'adblock-engine.bin'),
    settingsFile: path.join(app.getPath('userData'), 'adblock-settings.json'),
    onRequest: recordAdblockRequest,
    onChange: () => publish(),
  });
  adBlocker.init(profile);
  window = new BrowserWindow({
    title: 'Petrel', width: 1200, height: 800, minWidth: 680, minHeight: 470, show: false,
    icon: windowIcon,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d2320' : '#f5f4ee', titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 11 } }
      : { titleBarOverlay: { color: nativeTheme.shouldUseDarkColors ? '#171d1a' : '#eae9e1', symbolColor: nativeTheme.shouldUseDarkColors ? '#e4ebe4' : '#353c32', height: tabBarHeight } }),
    webPreferences: { preload: path.join(__dirname, '../preload/shell.js'), sandbox: true },
  });
  window.once('ready-to-show', () => {
    showFallbackTimer = setTimeout(showMainWindow, 1500);
    showFallbackTimer.unref?.();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const devServer = !app.isPackaged && process.env.VITE_DEV_SERVER_URL;
  addressSuggestions = createAddressSuggestions({
    owner: window,
    getHistory: () => browsingHistory,
    getBookmarks: () => bookmarks,
    internalPages,
    resolveAddress: address,
    navigate: url => navigate(tabs.get(active), url),
    rendererUrl: devServer ? new URL('/address-suggestions.html', devServer).href
      : pathToFileURL(path.join(__dirname, '../../dist/renderer/address-suggestions.html')).href,
  });
  pageControls = createPageControls({
    window,
    getPage: () => {
      const tab = tabs.get(active);
      return tab && !panel && !tab.home && !tab.error ? tab.view?.webContents ?? null : null;
    },
    publish,
  });
  toolsMenu = createToolsMenu({
    owner: window,
    rendererUrl: devServer ? new URL('/tools-menu.html', devServer).href
      : pathToFileURL(path.join(__dirname, '../../dist/renderer/tools-menu.html')).href,
    getState: () => ({
      ...pageControls.state(),
      canFind: Boolean(!panel && tabs.get(active) && !tabs.get(active).home && !tabs.get(active).error),
      dark: nativeTheme.shouldUseDarkColors,
    }),
    onAction: runToolsAction,
    onOpenChange: open => {
      toolsOpen = open;
      publish();
    },
  });
  aboutUpdater = createUpdater({ onChange: () => publish(), aria2Command });
  aboutUpdater.start();
  siteControls = createSiteControls({
    owner: window,
    rendererUrl: devServer ? new URL('/site-controls.html', devServer).href
      : pathToFileURL(path.join(__dirname, '../../dist/renderer/site-controls.html')).href,
    getState: () => {
      const origin = currentSite();
      const dark = nativeTheme.shouldUseDarkColors;
      if (!origin) return { origin: '', host: '', secure: true, dark };
      try {
        const parsed = new URL(origin);
        return { origin, host: parsed.host, secure: parsed.protocol === 'https:', dark };
      } catch {
        return { origin, host: origin, secure: false, dark };
      }
    },
    onAction: action => {
      if (action !== 'site-data') return;
      const origin = currentSite();
      if (origin) openDataDialog(origin);
    },
  });
  adblockPopup = createAdblockPopup({
    owner: window,
    rendererUrl: devServer ? new URL('/adblock-popup.html', devServer).href
      : pathToFileURL(path.join(__dirname, '../../dist/renderer/adblock-popup.html')).href,
    getState: adblockPopupState,
  });
  fullscreenExit = createFullscreenExit({
    owner: window,
    rendererUrl: devServer ? new URL('/fullscreen-exit.html', devServer).href
      : pathToFileURL(path.join(__dirname, '../../dist/renderer/fullscreen-exit.html')).href,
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
  window.on('closed', () => {
    stopFullscreenWatch();
    if (publishTimer) clearTimeout(publishTimer);
    if (topSitesTimer) clearTimeout(topSitesTimer);
    if (resizeTimer) clearTimeout(resizeTimer);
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
  });
  ipcMain.handle('aria2:settings', aria2Settings);
  ipcMain.handle('download:settings', manageDownloadSettings);
  ipcMain.handle('browser:state', event => trustShell(event) ? buildStateMessage(true) : null);
  ipcMain.on('browser:action', handle);
  ipcMain.on('page:reader', handleReaderEvent);
  ipcMain.on('password:offer', offerPassword);
  ipcMain.handle('password:manage', passwordAction);
  ipcMain.handle('browser:clear-data', deleteBrowserData);
  ipcMain.handle('history:manage', manageHistory);
  ipcMain.handle('translation:settings', translationSettings);
  ipcMain.handle('ai:settings', aiSettings);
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
    openAI(path.join(app.getPath('userData'), 'ai.bin'), path.join(app.getPath('userData'), 'translation.bin')).then(async service => {
      ai = service;
      return openTranslation(path.join(app.getPath('userData'), 'translation.bin'), service);
    }).then(store => {
      translation = store;
      translationStatus = '';
      for (const { view } of tabs.values()) view?.webContents.send('translation:palette', store.read()?.palette ?? 0);
      publish();
    }).catch(error => {
      translationStatus = error.message;
      publish();
    });
    openPasswords(path.join(app.getPath('userData'), 'passwords.bin')).then(store => {
      passwords = store;
      passwordStatus = '';
      publish();
    }).catch(() => {
      passwordStatus = '无法打开系统加密的本地密码库。';
      publish();
    });
  });
});
app.on('window-all-closed', () => app.quit());

module.exports = { buildPageMenu, buildTabMenu, buildBookmarkMenu, buildBookmarkFolderMenu, buildThemeMenu };
