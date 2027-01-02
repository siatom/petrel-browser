'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { agentEvents, AGENT_EVENTS } = require('../context/events');
const {
  ENTRY_ICON_BY_ACTION, STORAGE_SUMMARY_SCRIPT, defaultDegradeSnapshot, mergeDegradeState,
  shouldStartCollectors, degradeThresholdsFromPolicy, thresholdsMatch,
  normalizeEntryText, isAgentEntryAction, downloadEventPayload, normalizeStorageSnapshot,
  setActiveTabIdResolver,
} = require('../agent-host');
const { menuItem } = require('../menu-icons');
const { defaultSecuritySettings, normalizeSecurityPatch } = require('../security-settings');
const { TAB_SLEEP_MINUTES } = require('../performance-settings');
const { bookmarkFolderList, resolveBookmarkFolder, bookmarkFolderPath, updateBookmarks } = require('../bookmarks');
const { httpUrl, address } = require('../address');
const { HISTORY_RANGE_MINUTES, parseAgentTime } = require('../history-range');
const i18n = require('../i18n');
const { t } = i18n;

function createAgentController(deps) {
  const {
    app, nativeTheme, nativeImage,
    getWindow, getActive, getPanel, getSecurity, getAdBlocker, getPageControls, getAddressSuggestions,
    getAi, tabState, isTrustedShell,
    tabs, internalPages,
    publish, schedulePublish, layout, send, togglePanel, navigate, createTab, close, select,
    settingsController, bookmarkController, passwordController, historyController,
  } = deps;

  let agent;
  let agentOpen = false;
  let agentSessionStarted = false;
  let agentWidth = 380;
  let agentPosition = 'right';
  let agentWidthTimer;
  const agentMinWidth = 280;
  const agentMaxWidth = 680;
  const agentMinPageWidth = 360;
  let agentStateTimer;
  let pendingAgentState = null;
  // A4/P4/A7 宿主接线状态：全部懒创建（侧栏打开/首次右键 AI 入口时才实例化，启动路径零开销）。
  let providerRegistry; // A4 provider 注册表（只注册不启动；start/stop 由 syncCollectors 控制）
  let degradeController; // P4 降级控制器（纯状态机，无定时器）
  let degradeSignalsAttached = false; // powerMonitor 监听与 lag 采样器是否已挂载（仅侧栏打开期间）
  let degradePowerListeners = null;
  let lagSampler; // P4 事件循环延迟采样器（仅侧栏打开期间运行）
  let runtimeMode; // 懒加载缓存：../context/runtime-mode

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

// 提供给燕灵 Agent 的安全概览：当前生效的防护开关、DNS 配置与加密存储状态。
function agentSecurityState() {
  const base = getSecurity() ? getSecurity().snapshot() : { ...defaultSecuritySettings(), encryptionAvailable: false, message: '' };
  const adblock = getAdBlocker()?.state();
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
    savedPasswords: passwordController.passwords?.list().length ?? 0,
    adblockEnabled: adblock?.enabled ?? false,
    permissionsBlocked: true,
  };
}

function agentSidebarWidth(winWidth) {
  if (!agentOpen) return 0;
  const rail = settingsController.verticalTabBar() && !getWindow()?.isFullScreen() ? settingsController.uiSettings.tabBarWidth : 0;
  const max = Math.max(agentMinWidth, Math.min(agentMaxWidth, winWidth - rail - agentMinPageWidth));
  return Math.min(Math.max(agentWidth, agentMinWidth), max);
}

function agentPage() {
  const tab = tabs.get(getActive());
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
  if (!getWindow() || getWindow().isDestroyed()) return;
  const width = Number(value);
  if (!Number.isFinite(width)) return;
  const [winWidth] = getWindow().getContentSize();
  const rail = settingsController.verticalTabBar() && !getWindow().isFullScreen() ? settingsController.uiSettings.tabBarWidth : 0;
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
  if (!getWindow() || getWindow().isDestroyed()) return;
  const next = Boolean(open);
  if (next === agentOpen) return;
  agentOpen = next;
  getAddressSuggestions()?.close('dismiss');
  layout();
  publish();
  const tab = tabs.get(getActive());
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
    getWindow().webContents.focus();
  } else {
    // 侧栏关闭：卸载 powerMonitor 监听、停止 lag 采样器与常驻采集（保留控制器/注册表实例，不 dispose）。
    deactivateAgentHost();
    if (!getPanel() && tab && !tab.home && !tab.error && tab.view) tab.view.webContents.focus();
  }
}

const agentBrowser = {
  pageInfo: agentPageInfo,
  page: agentPage,
  // A3 自动上下文数据源：只读 A2 页面快照缓存（不触发任何页面注入），无缓存/无痕时 snapshot 为 null；
  // 标签页只提供数量与当前计数（不读标题/URL）。
  autoContext() {
    const page = agentPage();
    const activeTab = tabs.get(getActive());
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
        snapshot = require('../page-snapshot').snapshotCache.get(page.id) || null;
      } catch {
        snapshot = null;
      }
    }
    return {
      snapshot,
      tabs: [...tabs.values()].map(item => ({ active: item.id === getActive() })),
      incognito,
    };
  },
  // 仅返回当前页面来源可用的已保存账号（不含密码），供 Agent 选择后按来源校验读取凭据。
  savedLogins() {
    const page = agentPage();
    if (!page) return { error: t('agent.error.noPage') };
    const tab = [...tabs.values()].find(item => item.view?.webContents === page);
    if (tab?.incognito) return { error: t('agent.error.incognitoPassword') };
    if (!passwordController.passwords) return { error: t('agent.error.passwordsUnavailable') };
    return { candidates: passwordController.passwords.autofillCandidates(page.getURL()) };
  },
  savedLoginCredential(id) {
    const page = agentPage();
    if (!page || typeof id !== 'string') return null;
    const tab = [...tabs.values()].find(item => item.view?.webContents === page);
    if (tab?.incognito || !passwordController.passwords) return null;
    return passwordController.passwords.autofillCredential(id, page.getURL());
  },
  // A5 截图：捕获当前视口（或整页）并按性能预算降采样/压缩；压缩在异步分片里完成，不阻塞主线程 >50ms。
  // 返回 { base64, mimeType, width, height, bytes, fullPage, ... }；图像本体不落盘、不进日志。
  async captureScreenshot(options) {
    const page = agentPage();
    if (!page) return { error: t('agent.error.noPage') };
    let capture;
    try {
      capture = require('../agent-screenshot');
    } catch {
      return { error: t('agent.error.screenshotUnavailable') };
    }
    return capture.captureScreenshot(page, { fullPage: options?.fullPage === true, nativeImage });
  },
  snapshot() {
    const adblock = getAdBlocker()?.state();
    return {
      theme: { mode: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors },
      language: { current: i18n.getLanguage(), preference: i18n.getPreference() },
      font: { ...settingsController.fontSettings },
      performance: settingsController.performanceSummary(),
      adblock: adblock ? {
        enabled: adblock.enabled,
        updating: adblock.updating,
        rules: adblock.rules.map(rule => ({ id: rule.id, name: rule.name, enabled: rule.enabled })),
        customUrlCount: adblock.customUrls.length,
      } : null,
      security: agentSecurityState(),
      bookmarkBarMode: bookmarkController.bookmarkBarMode,
      zoomFactor: getPageControls().state().zoomFactor,
      panel: getPanel(),
      agentOpen,
      bookmarksCount: bookmarkController.bookmarks.filter(item => item.url).length,
      tabs: [...tabs.values()].map(item => {
        const state = tabState(item);
        return { id: item.id, title: state.title, url: state.url, active: item.id === getActive(), loading: state.loading, incognito: item.incognito };
      }),
      currentPage: agentPageInfo(),
    };
  },
  async control(name, args) {
    const input = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'set_theme': {
        if (!['system', 'light', 'dark'].includes(input.mode)) return { error: 'mode 只能是 system、light 或 dark' };
        settingsController.setTheme(input.mode);
        return { ok: true, theme: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors };
      }
      case 'set_language': {
        if (!['zh-CN', 'en-US', 'system'].includes(input.language)) return { error: 'language 只能是 zh-CN、en-US 或 system' };
        settingsController.setLanguage(input.language);
        return { ok: true, language: i18n.getLanguage(), preference: i18n.getPreference() };
      }
      case 'set_font': {
        const patch = {};
        for (const key of ['size', 'standard', 'serif', 'sansSerif', 'monospace', 'math']) {
          if (input[key] !== undefined) patch[key] = input[key];
        }
        if (!Object.keys(patch).length) return { error: '没有提供要修改的字体字段' };
        settingsController.setFontSettings(patch);
        return { ok: true, font: { ...settingsController.fontSettings } };
      }
      case 'set_adblock': {
        if (typeof input.enabled !== 'boolean') return { error: 'enabled 必须是布尔值' };
        getAdBlocker()?.setEnabled(input.enabled);
        return { ok: true, adblock: getAdBlocker()?.state().enabled };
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
        settingsController.setPerformanceSettings(patch);
        if (settingsController.performanceMessage) return { error: t(settingsController.performanceMessage) };
        const performance = settingsController.performanceSummary();
        return {
          ok: true,
          performance,
          ...(performance.restartRequired ? { note: '硬件加速更改需要重启浏览器后生效' } : {}),
        };
      }
      case 'set_security': {
        if (!getSecurity()) return { error: '安全设置当前不可用' };
        const parsed = normalizeSecurityPatch(input, getSecurity().settings());
        if (parsed.error) return { error: parsed.error };
        if (parsed.reset) {
          getSecurity().reset();
          const message = getSecurity().snapshot().message;
          if (message) return { error: message };
          return { ok: true, security: agentSecurityState() };
        }
        getSecurity().update(parsed.patch);
        const message = getSecurity().snapshot().message;
        if (message) return { error: message };
        return { ok: true, security: agentSecurityState() };
      }
      case 'set_bookmark_bar_mode': {
        if (!['home', 'always', 'never'].includes(input.mode)) return { error: 'mode 只能是 home、always 或 never' };
        bookmarkController.setBookmarkBarMode(input.mode);
        return { ok: true, bookmarkBarMode: bookmarkController.bookmarkBarMode };
      }
      case 'zoom_page': {
        const actions = { in: 'zoom-in', out: 'zoom-out', reset: 'zoom-reset' };
        if (!actions[input.action]) return { error: 'action 只能是 in、out 或 reset' };
        if (!agentPage() || getPanel()) return { error: '当前没有可缩放的网页' };
        getPageControls().act(actions[input.action]);
        return { ok: true, zoomFactor: getPageControls().state().zoomFactor };
      }
      case 'open_panel': {
        if (typeof input.panel !== 'string' || !internalPages.has(input.panel)) return { error: '不支持的面板: ' + input.panel };
        togglePanel(input.panel, true);
        return { ok: true, panel: getPanel() };
      }
      case 'close_panel': {
        if (getPanel()) togglePanel(getPanel(), false);
        return { ok: true, panel: getPanel() };
      }
      case 'navigate': {
        if (typeof input.url !== 'string' || !input.url.trim()) return { error: 'url 不能为空' };
        const url = httpUrl(input.url.trim()) || address(input.url.trim());
        if (!httpUrl(url)) return { error: '无效的网址（仅支持 http/https）' };
        const tab = tabs.get(getActive());
        // 没有打开任何标签页时直接新建标签打开，避免用户要求“打开某网址”时在空窗口里卡死。
        if (!tab) {
          createTab(url, true);
          return { ok: true, url, openedNewTab: true };
        }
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
        if (!tabs.has(getActive())) return { error: '没有可关闭的标签页' };
        close(getActive());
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
        const existing = bookmarkController.bookmarks.find(item => item.url === url);
        if (existing) return { ok: true, existed: true, url, title: existing.title };
        const title = (typeof input.title === 'string' && input.title.trim().slice(0, 256)) ||
          (page && page.getURL() === url && page.getTitle()) || url;
        const favicon = page && page.getURL() === url ? tabs.get(getActive())?.favicon : undefined;
        bookmarkController.saveBookmarks([...bookmarkController.bookmarks, { url, title, ...(favicon && { favicon }) }]);
        return { ok: true, url, title };
      }
      case 'remove_bookmark': {
        const page = agentPage();
        const url = typeof input.url === 'string' && input.url.trim() ? httpUrl(input.url.trim()) : page ? httpUrl(page.getURL()) : null;
        if (!url) return { error: '没有可删除的网址' };
        if (!bookmarkController.bookmarks.some(item => item.url === url)) return { error: '未找到对应书签' };
        bookmarkController.saveBookmarks(bookmarkController.bookmarks.filter(item => item.url !== url));
        return { ok: true, url };
      }
      case 'update_bookmark': {
        const page = agentPage();
        const target = typeof input.url === 'string' && input.url.trim() ? httpUrl(input.url.trim()) : page ? httpUrl(page.getURL()) : null;
        if (!target) return { error: '没有可修改的网址' };
        const existing = bookmarkController.bookmarks.find(item => item.url === target);
        if (!existing) return { error: '未找到对应书签' };
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 256) : existing.title;
        const nextUrl = typeof input.new_url === 'string' && input.new_url.trim() ? httpUrl(input.new_url.trim()) : existing.url;
        if (!nextUrl) return { error: '无效的新网址（仅支持 http/https）' };
        if (!title) return { error: '标题不能为空' };
        if (title === existing.title && nextUrl === existing.url) return { ok: true, unchanged: true, bookmark: { title, url: nextUrl } };
        try {
          bookmarkController.saveBookmarks(updateBookmarks(bookmarkController.bookmarks, 'bookmark-edit', { key: existing.url, title, url: nextUrl }, httpUrl));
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
        const allFolders = bookmarkFolderList(bookmarkController.bookmarks);
        const pathById = new Map(allFolders.map(folder => [folder.id, folder.path]));
        const pages = bookmarkController.bookmarks.filter(item => item.url);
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
          const resolved = resolveBookmarkFolder(bookmarkController.bookmarks, String(input.parent));
          if (resolved.error) return { error: resolved.error };
          if (!resolved.folder) return { error: '父文件夹无效' };
          parentId = resolved.folder.id;
        }
        const existing = bookmarkController.bookmarks.find(item => item.id && item.parentId === parentId && item.title === title);
        if (existing) {
          return { ok: true, existed: true, folder: { id: existing.id, title: existing.title, path: bookmarkFolderPath(bookmarkController.bookmarks, existing.id) } };
        }
        if (!bookmarkController.hasStorage) return { error: t('bookmark.error.storageUnavailable') };
        let next;
        try {
          next = updateBookmarks(bookmarkController.bookmarks, 'bookmark-folder-add', { title, parentId }, httpUrl);
        } catch (error) {
          return { error: error.message };
        }
        bookmarkController.saveBookmarks(next);
        if (bookmarkController.bookmarks !== next) return { error: bookmarkController.bookmarkMessage || t('bookmark.error.saveFailed') };
        const created = next[0];
        return { ok: true, folder: { id: created.id, title: created.title, path: bookmarkFolderPath(bookmarkController.bookmarks, created.id) } };
      }
      case 'move_bookmark': {
        const hasFolder = typeof input.folder === 'string' && input.folder.trim() !== '';
        const hasUrl = typeof input.url === 'string' && input.url.trim() !== '';
        if (hasFolder && hasUrl) return { error: 'url 和 folder 只能传一个' };
        let key;
        let label;
        if (hasFolder) {
          const resolved = resolveBookmarkFolder(bookmarkController.bookmarks, input.folder);
          if (resolved.error) return { error: resolved.error };
          if (!resolved.folder) return { error: 'folder 不能为空' };
          key = resolved.folder.id;
          label = { type: 'folder', title: resolved.folder.title, path: resolved.path };
        } else {
          const page = agentPage();
          const url = hasUrl ? httpUrl(input.url.trim()) : page ? httpUrl(page.getURL()) : null;
          if (!url) return { error: hasUrl ? '无效的网址（仅支持 http/https）' : '没有可移动的书签' };
          const existing = bookmarkController.bookmarks.find(item => item.url === url);
          if (!existing) return { error: '未找到对应书签' };
          key = existing.id ?? existing.url;
          label = { type: 'bookmark', title: existing.title, url: existing.url };
        }
        let parentId;
        if (input.target !== undefined && input.target !== null && String(input.target).trim() !== '') {
          const resolved = resolveBookmarkFolder(bookmarkController.bookmarks, String(input.target));
          if (resolved.error) return { error: resolved.error };
          if (!resolved.folder) return { error: 'target 不能为空' };
          parentId = resolved.folder.id;
        }
        const current = bookmarkController.bookmarks.find(item => (item.id ?? item.url) === key);
        if (current && current.parentId === parentId) {
          return {
            ok: true, unchanged: true, type: label.type, title: label.title,
            ...(label.url ? { url: label.url } : {}),
            folder: label.type === 'folder' ? label.path : (parentId ? bookmarkFolderPath(bookmarkController.bookmarks, parentId) : ''),
          };
        }
        if (!bookmarkController.hasStorage) return { error: t('bookmark.error.storageUnavailable') };
        let next;
        try {
          next = updateBookmarks(bookmarkController.bookmarks, 'bookmark-move', { keys: [key], parentId }, httpUrl);
        } catch (error) {
          return { error: error.message };
        }
        bookmarkController.saveBookmarks(next);
        if (bookmarkController.bookmarks !== next) return { error: bookmarkController.bookmarkMessage || t('bookmark.error.saveFailed') };
        const folder = label.type === 'folder' ? bookmarkFolderPath(bookmarkController.bookmarks, key) : (parentId ? bookmarkFolderPath(bookmarkController.bookmarks, parentId) : '');
        return {
          ok: true, type: label.type, title: label.title,
          ...(label.url ? { url: label.url } : {}),
          folder,
        };
      }
      case 'search_history': {
        if (!historyController.browsingHistory) return { error: '历史记录不可用' };
        const query = typeof input.query === 'string' ? input.query.trim() : '';
        if (!query) return { error: 'query 不能为空' };
        const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 30);
        const result = historyController.browsingHistory.list(query, 0);
        return { rows: (result.rows ?? []).slice(0, limit).map(row => ({ title: row.title, url: row.url, visitedAt: row.visitedAt })) };
      }
      case 'clear_history': {
        if (!historyController.browsingHistory) return { error: '历史记录不可用' };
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
          deleted = historyController.browsingHistory.clearFiltered({ since, until, ...(site ? { site } : {}) });
        } catch (error) {
          return { error: error instanceof TypeError ? 'site 参数无效' : '无法清除历史记录' };
        }
        if (deleted > 0) {
          historyController.historyMessage = '';
          historyController.bumpRevision();
          historyController.clearTopSitesCache();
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
// 首次打开侧栏（toggleAgent）、查询状态（state）、发消息或策略/审计动作时才 require('../agent') 并实例化；
// 存储初始化、策略/设置文件读取、审计存储与事件订阅都随之延后到真正使用时。
function ensureAgent() {
  if (agent) return agent;
  const { createAgent } = require('../agent');
  // A4：provider 注册表随首次创建 Agent 时再创建并注册（只注册不启动、不订阅，空闲零开销）。
  const providers = ensureContextProviders();
  agent = createAgent({
    getAI: () => getAi(),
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
  setActiveTabIdResolver(() => getActive());
  return agent;
}

async function manageAgent(event, action, value) {
  if (!isTrustedShell(event)) return { error: t('common.error.notAllowed') };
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
    const { handleAgentPolicyAction, isPolicyAction } = require('../agent-policy-actions');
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
  if (!runtimeMode) runtimeMode = require('../context/runtime-mode');
  return runtimeMode;
}

// 读取落盘策略设置（缺失/损坏由 loadPolicySettings 回退默认，不抛错）；只在侧栏开关、策略动作后等低频时机调用。
function readAgentPolicySettings() {
  try {
    return require('../agent-policy-store').loadPolicySettings(agentPolicyFile()).settings;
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
  const { createProviderRegistry } = require('../context/providers');
  const { registerBuiltinProviders } = require('../context/providers/builtin');
  providerRegistry = createProviderRegistry({
    subscribe: (events, handler) => agentEvents.subscribe(events, handler),
  });
  let redact = null;
  try { redact = require('../redact'); } catch { redact = null; }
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
  const tab = tabs.get(getActive());
  const page = tab?.view?.webContents;
  if (!tab || tab.incognito || getPanel() || tab.home || tab.error || tab.sleeping || !page || page.isDestroyed()) {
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
    const resolved = require.resolve('../page-snapshot');
    if (require.cache[resolved]) {
      const mod = require('../page-snapshot');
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
    const resolved = require.resolve('../page-snapshot');
    if (!require.cache[resolved]) return;
    const { snapshotCache } = require('../page-snapshot');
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
  if (!getWindow() || getWindow().isDestroyed()) return;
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
  const ai = getAi();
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
    const { buildSelectionEntryItems, resolveEntryAction } = require('../agent-entries');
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

  function loadPreferences() {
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
  }

  function refresh() {
    agent?.refresh?.();
  }

  function flush() {
    agent?.flush?.();
  }

  function clearTimers() {
    if (agentWidthTimer) {
      clearTimeout(agentWidthTimer);
      agentWidthTimer = undefined;
    }
  }

  return {
    loadPreferences,
    refresh,
    flush,
    clearTimers,
    agentSidebarWidth,
    setAgentWidth,
    setAgentPosition,
    toggleAgent,
    manageAgent,
    probeSafeStorage,
    activateAgentHost,
    deactivateAgentHost,
    disposeAgentHost,
    publishDownloadEvent,
    buildAgentEntryMenuItems,
    handleAddressAiCommand,
    get agentOpen() { return agentOpen; },
    get agentWidth() { return agentWidth; },
    get agentPosition() { return agentPosition; },
  };
}

module.exports = { createAgentController };
