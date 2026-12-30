import { reactive } from 'vue';
import {
  bridge,
  type BookmarkCommand,
  type BrowserState,
  type DownloadRow,
  type TabState,
} from '../api/bridge';

export const state = reactive<BrowserState>({
  pageControls: { zoomFactor: 1, canZoomIn: false, canZoomOut: false, canResetZoom: false, fullScreen: false, devToolsOpen: false },
  theme: { mode: 'system', dark: false, message: '' },
  defaultBrowser: { supported: false, isDefault: false, registered: false, ready: false, message: '' },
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
  passwordReady: false,
  translationStatus: '',
  find: null,
});

export const downloads = reactive<{ rows: DownloadRow[] }>({ rows: [] });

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
const findFocusCallbacks = new Set<() => void>();
const resizeCallbacks = new Set<(width: number) => void>();

export function onAddressInput(callback: Callback<AddressInput>): void {
  addressInputCallbacks.add(callback);
}

export function focusAddressInput(input: AddressInput): void {
  for (const callback of addressInputCallbacks) callback(input);
}

export function onBookmarkCommand(callback: Callback<BookmarkCommand>): void {
  bookmarkCommandCallbacks.add(callback);
}

export function onFocus(callback: () => void): void {
  focusCallbacks.add(callback);
}

export function onFindFocus(callback: () => void): void {
  findFocusCallbacks.add(callback);
}

export function onResize(callback: (width: number) => void): void {
  resizeCallbacks.add(callback);
}

export function initStore(): void {
  if (!Object.getOwnPropertyDescriptor(window, 'bookmarks')) {
    Object.defineProperty(window, 'bookmarks', { get: () => state.bookmarks, configurable: true });
  }
  bridge.onState(next => {
    Object.assign(state, next);
    if (next.theme) document.documentElement.dataset.theme = next.theme.dark ? 'dark' : 'light';
  });
  bridge.onDownloads(rows => {
    downloads.rows = rows;
  });
  bridge.onFocus(() => {
    for (const callback of focusCallbacks) callback();
  });
  bridge.onFindFocus(() => {
    for (const callback of findFocusCallbacks) callback();
  });
  bridge.onResize(width => {
    for (const callback of resizeCallbacks) callback(width);
  });
  bridge.onBookmarkCommand(command => {
    for (const callback of bookmarkCommandCallbacks) callback(command);
  });
}

export function act(action: string, value?: unknown): void {
  bridge.act(action, value);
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
