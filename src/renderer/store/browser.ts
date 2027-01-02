import { reactive } from 'vue';
import {
  bridge,
  type BookmarkCommand,
  type BrowserState,
  type BrowserStateUpdate,
  type DownloadRow,
  type TabState,
} from '../api/bridge';
import { setLanguage } from '../i18n';
import { applyUiAppearance } from '../ui-appearance';
import { formatShortcutParts } from '../utils/platform';

export const state = reactive<BrowserState>({
  language: 'zh-CN',
  languagePreference: 'system',
  systemLanguage: 'zh-CN',
  languageMessage: '',
  agent: { open: false, width: 380, position: 'right' },
  pageControls: { zoomFactor: 1, canZoomIn: false, canZoomOut: false, canResetZoom: false, fullScreen: false, devToolsOpen: false },
  theme: { mode: 'system', dark: false, message: '' },
  font: { size: 16, standard: '', serif: '', sansSerif: '', monospace: '', math: '', message: '' },
  ui: { font: '', size: 'standard', tabBarPosition: 'top', tabBarWidth: 224, message: '' },
  shortcuts: { items: [], message: '' },
  performance: {
    hardwareAcceleration: true, hardwareAccelerationActive: true, backgroundThrottling: true,
    tabSleep: true, tabSleepMinutes: 5, sleepingTabs: 0, sleepingSavedMB: 0, memoryMB: 0, cpuPercent: 0, processCount: 0,
    cacheSize: 0, cacheClearing: false, message: '', cacheMessage: '',
  },
  security: {
    httpsFirst: true, dnsMode: 'off', dnsProvider: 'cloudflare', dnsCustomUrl: '', sendDnt: true,
    blockThirdPartyCookies: false, clearOnExit: false, clearCacheOnExit: true, clearCookiesOnExit: true,
    clearHistoryOnExit: false, passwordAutofill: true, passwordSavePrompt: true,
    encryptionAvailable: false, savedPasswords: 0, message: '',
  },
  defaultBrowser: { supported: false, isDefault: false, registered: false, readonly: false, ready: false, message: '' },
  about: {
    version: '', githubUrl: 'https://github.com/siatom/petrel-browser', autoCheck: true, status: 'idle',
    latestVersion: '', releaseUrl: '', assetName: '', canInstall: false, progress: 0, message: '',
  },
  adblock: { enabled: true, updating: false, updatedAt: 0, message: '', rules: [], customUrls: [] },
  tabs: [],
  active: 0,
  panel: null,
  bookmarks: [],
  bookmarkMessage: '',
  bookmarkRevision: 0,
  bookmarkIconSyncing: false,
  bookmarkLinkCheck: { checking: false, completed: 0, total: 0, results: [] },
  offer: null,
  favicons: [],
  topSites: [],
  bookmarkBarVisible: false,
  bookmarkBarMode: 'home',
  toolsOpen: false,
  historyRevision: 0,
  historyMessage: '',
  passwords: [],
  passwordStatus: '',
  passwordMessage: '',
  passwordReady: false,
  translationStatus: '',
});

export const downloads = reactive<{ rows: DownloadRow[] }>({ rows: [] });

export type SettingsSection = 'appearance' | 'shortcuts' | 'font' | 'security' | 'performance' | 'ai' | 'translation' | 'adblock' | 'engines' | 'downloads' | 'about';
export const settingsView = reactive<{ section: SettingsSection }>({ section: 'appearance' });
const SETTINGS_SECTIONS: SettingsSection[] = ['appearance', 'shortcuts', 'font', 'security', 'performance', 'ai', 'translation', 'adblock', 'engines', 'downloads', 'about'];

export function openSettings(section: SettingsSection = 'appearance'): void {
  settingsView.section = section;
  act('open-settings');
}

type Callback<T> = (value: T) => void;
export interface AddressInput {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: 'forward' | 'backward' | 'none';
}

const addressInputCallbacks = new Set<Callback<AddressInput>>();
const bookmarkCommandCallbacks = new Set<Callback<BookmarkCommand>>();
const focusCallbacks = new Set<() => void>();
const resizeCallbacks = new Set<(width: number) => void>();
let pendingBookmarkCommand: { command: BookmarkCommand; at: number } | null = null;

export function onAddressInput(callback: Callback<AddressInput>): void {
  addressInputCallbacks.add(callback);
}

export function focusAddressInput(input: AddressInput): void {
  for (const callback of addressInputCallbacks) callback(input);
}

export function onBookmarkCommand(callback: Callback<BookmarkCommand>): void {
  bookmarkCommandCallbacks.add(callback);
  if (pendingBookmarkCommand && Date.now() - pendingBookmarkCommand.at < 3000) {
    const { command } = pendingBookmarkCommand;
    pendingBookmarkCommand = null;
    callback(command);
  }
}

export function onFocus(callback: () => void): void {
  focusCallbacks.add(callback);
}

export function onResize(callback: (width: number) => void): void {
  resizeCallbacks.add(callback);
}

function applyState(next: BrowserStateUpdate): void {
  if (next.tabs) state.tabs = next.tabs;
  if (next.tabUpdates) {
    const indexById = new Map(state.tabs.map((tab, index) => [tab.id, index]));
    for (const update of next.tabUpdates) {
      const index = indexById.get(update.id);
      if (index !== undefined) state.tabs[index] = update;
      else {
        indexById.set(update.id, state.tabs.length);
        state.tabs.push(update);
      }
    }
  }
  const { tabs: _tabs, tabUpdates: _tabUpdates, ...rest } = next;
  Object.assign(state, rest);
  if (next.language) setLanguage(next.language);
  if (next.theme) document.documentElement.dataset.theme = next.theme.dark ? 'dark' : 'light';
  if (next.ui) applyUiAppearance(next.ui);
}

export async function initStore(): Promise<void> {
  if (!Object.getOwnPropertyDescriptor(window, 'bookmarks')) {
    Object.defineProperty(window, 'bookmarks', { get: () => state.bookmarks, configurable: true });
  }
  bridge.onState(applyState);
  bridge.onSettingsSection(section => {
    if ((SETTINGS_SECTIONS as string[]).includes(section)) settingsView.section = section as SettingsSection;
  });
  bridge.onDownloads(rows => {
    downloads.rows = rows;
  });
  // 进度增量只更新活跃行的进度字段，避免整表替换导致分组/排序计算与全部行重渲染。
  bridge.onDownloadProgress(patches => {
    if (!Array.isArray(patches) || !patches.length) return;
    const byId = new Map(downloads.rows.map(row => [row.id, row]));
    for (const patch of patches) {
      const row = byId.get(patch.id);
      if (!row) continue;
      if (typeof patch.received === 'number') row.received = patch.received;
      if (typeof patch.total === 'number') row.total = patch.total;
      if (typeof patch.speed === 'number') row.speed = patch.speed;
      if (typeof patch.connections === 'number') row.connections = patch.connections;
    }
  });
  bridge.onFocus(() => {
    for (const callback of focusCallbacks) callback();
  });
  bridge.onResize(width => {
    for (const callback of resizeCallbacks) callback(width);
  });
  bridge.onBookmarkCommand(command => {
    if (bookmarkCommandCallbacks.size <= 1) pendingBookmarkCommand = { command, at: Date.now() };
    for (const callback of bookmarkCommandCallbacks) callback(command);
  });
  try {
    const initial = await bridge.initialState();
    if (initial) applyState(initial);
  } catch {
    // 初始状态读取失败时保留默认状态，后续状态推送仍会更新界面。
  }
}

export function act(action: string, value?: unknown): void {
  bridge.act(action, value);
}

export function shortcutText(id: string, fallback = ''): string {
  const item = state.shortcuts.items.find(entry => entry.id === id);
  return item ? formatShortcutParts(item.accelerator).join('+') : fallback;
}

export function activeTab(): TabState | undefined {
  return state.tabs.find(tab => tab.id === state.active);
}

export function tabUrl(tab: TabState | undefined): string {
  return tab?.error || (tab?.url === 'about:blank' ? '' : tab?.url) || '';
}

export function activeUrl(): string {
  return tabUrl(activeTab());
}
