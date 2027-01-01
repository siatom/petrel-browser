<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type {
  BookmarkPopupBarItem,
  BookmarkPopupFolder,
  BookmarkPopupItem,
  BookmarkPopupPayload,
  BookmarkPopupRect,
} from '../api/bridge';
import { t } from '../i18n';
import { bookmarkDragOpenDelay } from '../utils/drag';
import folderIcon from '../../../assets/icons/default-folder.svg';
import bookmarkIcon from '../../../assets/icons/default-bookmark.svg';

interface PanelState {
  id: number;
  depth: number;
  parentId: number;
  anchorKey: string;
  anchorTitle: string;
  anchorRect: BookmarkPopupRect | null;
  folderKey: string;
  items: BookmarkPopupItem[];
  x: number;
  y: number;
  left: number;
  top: number;
  maxHeight: number;
  ready: boolean;
  dropInside: boolean;
}

const dragType = 'application/x-petrel-bookmark';
const panels = ref<PanelState[]>([]);
const dropMarks = reactive<Record<string, string>>({});
const bar = ref<BookmarkPopupRect | null>(null);
const barItems = ref<BookmarkPopupBarItem[]>([]);
const barIndicatorX = ref<number | null>(null);
const folderTargets = ref<BookmarkPopupFolder[]>([]);
const renamingKey = ref<string | null>(null);
const renameValue = ref('');
const renameWidth = ref(120);
const panelEls = new Map<number, HTMLElement>();
let panelSeq = 0;
let currentFolderId = '';
let activeFolder = '';
let pinnedFolder = '';
let viewReadySent = false;
let renameOriginal = '';
let draggingKey = '';
let externalDragKey = '';
let dragOpenTimer: number | undefined;
let dragOpenKey = '';

function act(action: string, value?: unknown): void {
  window.bookmarkPopup.act(action, value);
}

function setPanelEl(id: number, element: unknown): void {
  if (element instanceof HTMLElement) panelEls.set(id, element);
  else panelEls.delete(id);
}

function cancelDragOpen(): void {
  if (dragOpenTimer !== undefined) window.clearTimeout(dragOpenTimer);
  dragOpenTimer = undefined;
  dragOpenKey = '';
}

function scheduleDragOpen(key: string, open: () => void): void {
  if (dragOpenKey === key) return;
  cancelDragOpen();
  dragOpenKey = key;
  dragOpenTimer = window.setTimeout(() => {
    dragOpenTimer = undefined;
    dragOpenKey = '';
    open();
  }, bookmarkDragOpenDelay);
}

function isBookmarkDrag(event: DragEvent): boolean {
  return Boolean(draggingKey || externalDragKey) || Boolean(event.dataTransfer?.types.includes(dragType));
}

function dragKeyOf(event: DragEvent): string {
  return event.dataTransfer?.getData(dragType) || draggingKey || externalDragKey;
}

function findItem(key: string): BookmarkPopupItem | undefined {
  const search = (items: BookmarkPopupItem[]): BookmarkPopupItem | undefined => {
    for (const item of items) {
      if (item.key === key) return item;
      if (item.children) {
        const found = search(item.children);
        if (found) return found;
      }
    }
    return undefined;
  };
  for (const panel of panels.value) {
    const found = search(panel.items);
    if (found) return found;
  }
  return undefined;
}

function containsKey(items: BookmarkPopupItem[], key: string): boolean {
  return items.some(item => item.key === key || Boolean(item.children && containsKey(item.children, key)));
}

function buttonsOf(panel: PanelState): HTMLButtonElement[] {
  return Array.from(panelEls.get(panel.id)?.querySelectorAll<HTMLButtonElement>('button') ?? []);
}

function buttonOf(key: string): HTMLButtonElement | null {
  for (const panel of panels.value) {
    const button = panelEls.get(panel.id)?.querySelector<HTMLButtonElement>('[data-key="' + CSS.escape(key) + '"]');
    if (button) return button;
  }
  return null;
}

function isExpanded(panel: PanelState, item: BookmarkPopupItem): boolean {
  const child = panels.value[panel.depth + 1];
  return Boolean(child && child.parentId === panel.id && child.anchorKey === item.key);
}

function trimPanels(count: number): void {
  cancelDragOpen();
  if (panels.value.length <= count) return;
  const removed = panels.value.slice(count);
  panels.value = panels.value.slice(0, count);
  for (const panel of removed) panelEls.delete(panel.id);
  if (renamingKey.value && removed.some(panel => containsKey(panel.items, renamingKey.value ?? ''))) renamingKey.value = null;
}

function positionPanel(panel: PanelState): void {
  const element = panelEls.get(panel.id);
  if (!element || !panels.value.some(entry => entry.id === panel.id)) return;
  const rect = element.getBoundingClientRect();
  let left = panel.x;
  // 子菜单右侧空间不足时翻转到父菜单左侧，与原生菜单习惯一致。
  if (panel.depth > 0 && panel.anchorRect && panel.x + rect.width > innerWidth - 8) {
    left = panel.anchorRect.left - rect.width - 7;
  }
  panel.left = Math.max(8, Math.min(left, innerWidth - rect.width - 8));
  panel.top = Math.max(panel.top, Math.min(panel.y, innerHeight - rect.height - 8));
  panel.ready = true;
  if (panel.depth === 0 && !viewReadySent) {
    // 等首帧菜单样式生效后再通知主进程显示窗口，避免首次打开出现空白透明窗。
    void nextTick(() => {
      if (viewReadySent) return;
      viewReadySent = true;
      act('view-ready');
    });
  }
}

function addPanel(options: {
  items: BookmarkPopupItem[];
  x: number;
  y: number;
  depth: number;
  folderKey: string;
  anchorKey: string;
  anchorTitle: string;
  anchorRect: BookmarkPopupRect | null;
  parentId: number;
}): PanelState {
  const id = ++panelSeq;
  const top = options.depth > 0
    ? panels.value[0]?.top ?? 8
    : Math.max(8, Math.min(options.y, innerHeight - 52));
  const panel: PanelState = {
    id,
    depth: options.depth,
    parentId: options.parentId,
    anchorKey: options.anchorKey,
    anchorTitle: options.anchorTitle,
    anchorRect: options.anchorRect,
    folderKey: options.folderKey,
    items: options.items,
    x: options.x,
    y: options.y,
    left: 8,
    top,
    maxHeight: Math.max(0, innerHeight - top - 8),
    ready: false,
    dropInside: false,
  };
  panels.value.push(panel);
  void nextTick(() => positionPanel(panels.value.find(entry => entry.id === id) ?? panel));
  return panel;
}

function openFolder(panel: PanelState, item: BookmarkPopupItem, element: HTMLElement): void {
  if (!item.children || isExpanded(panel, item)) return;
  const rect = element.getBoundingClientRect();
  trimPanels(panel.depth + 1);
  addPanel({
    items: item.children,
    x: rect.right + 7,
    y: rect.top - 5,
    depth: panel.depth + 1,
    folderKey: item.key,
    anchorKey: item.key,
    anchorTitle: item.title,
    anchorRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    parentId: panel.id,
  });
}

function itemTitle(item: BookmarkPopupItem): string {
  return item.url ? item.title + '\n' + item.url : item.title;
}

function faviconOf(item: BookmarkPopupItem): string {
  if (item.children) return folderIcon;
  return item.favicon || bookmarkIcon;
}

function onIconError(event: Event): void {
  const image = event.target as HTMLImageElement;
  if (image.dataset.fallback) return;
  image.dataset.fallback = '1';
  image.src = bookmarkIcon;
}

function panelStyle(panel: PanelState): Record<string, string> {
  return {
    left: panel.left + 'px',
    top: panel.top + 'px',
    maxHeight: panel.maxHeight + 'px',
    visibility: panel.ready ? 'visible' : 'hidden',
  };
}

function rectStyle(rect: BookmarkPopupRect): Record<string, string> {
  return {
    left: rect.left + 'px',
    top: rect.top + 'px',
    width: rect.right - rect.left + 'px',
    height: rect.bottom - rect.top + 'px',
  };
}

const barDropStyle = computed<Record<string, string>>(() => (bar.value ? rectStyle(bar.value) : {}));

const barIndicatorStyle = computed<Record<string, string>>((): Record<string, string> => {
  const rect = bar.value;
  if (!rect) return {};
  const x = barIndicatorX.value;
  const left = x === null ? rect.left : Math.max(rect.left, Math.min(x, rect.right));
  return {
    left: left + 'px',
    top: rect.top + 3 + 'px',
    height: Math.max(0, rect.bottom - rect.top - 6) + 'px',
    display: x === null ? 'none' : 'block',
  };
});

function onItemHover(panel: PanelState, item: BookmarkPopupItem, event: MouseEvent): void {
  const element = event.currentTarget as HTMLElement;
  if (item.children) openFolder(panel, item, element);
  else trimPanels(panel.depth + 1);
}

function onItemClick(panel: PanelState, item: BookmarkPopupItem, event: MouseEvent): void {
  if (item.children) {
    openFolder(panel, item, event.currentTarget as HTMLElement);
    return;
  }
  act('open', { key: item.key, newTab: event.ctrlKey || event.metaKey });
}

function onItemAux(item: BookmarkPopupItem, event: MouseEvent): void {
  if (event.button !== 1 || !item.url) return;
  event.preventDefault();
  act('open', { key: item.key, newTab: true });
}

function onItemContext(item: BookmarkPopupItem, event: MouseEvent): void {
  event.preventDefault();
  act('context', { key: item.key, x: event.clientX, y: event.clientY });
}

function endDrag(): void {
  draggingKey = '';
  cancelDragOpen();
  document.body.classList.remove('is-bookmark-dragging');
  barIndicatorX.value = null;
  for (const key of Object.keys(dropMarks)) delete dropMarks[key];
  for (const panel of panels.value) panel.dropInside = false;
}

function onItemDragStart(event: DragEvent, panel: PanelState, item: BookmarkPopupItem): void {
  draggingKey = item.key;
  document.body.classList.add('is-bookmark-dragging');
  event.dataTransfer?.setData(dragType, item.key);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  trimPanels(panel.depth + 1);
}

function onItemDragOver(event: DragEvent, panel: PanelState, item: BookmarkPopupItem): void {
  if (!isBookmarkDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  const element = event.currentTarget as HTMLElement;
  const rect = element.getBoundingClientRect();
  const ratio = (event.clientY - rect.top) / rect.height;
  const position = item.children && ratio > 0.25 && ratio < 0.75 ? 'inside' : ratio < 0.5 ? 'before' : 'after';
  dropMarks[item.key] = position;
  if (item.children && position === 'inside' && !isExpanded(panel, item)) {
    scheduleDragOpen(item.key, () => openFolder(panel, item, element));
  } else if (dragOpenKey === item.key) {
    cancelDragOpen();
  }
}

function onItemDragLeave(event: DragEvent, item: BookmarkPopupItem): void {
  const element = event.currentTarget as HTMLElement;
  if (element.contains(event.relatedTarget as Node | null)) return;
  delete dropMarks[item.key];
  if (dragOpenKey === item.key) cancelDragOpen();
}

function onItemDrop(event: DragEvent, item: BookmarkPopupItem): void {
  event.preventDefault();
  cancelDragOpen();
  const key = dragKeyOf(event);
  const position = dropMarks[item.key];
  if (key && position) act('drop', { key, targetKey: item.key, position });
  delete dropMarks[item.key];
}

function onItemKeydown(event: KeyboardEvent, panel: PanelState, item: BookmarkPopupItem): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return;
  event.preventDefault();
  const element = event.currentTarget as HTMLButtonElement;
  const buttons = buttonsOf(panel);
  const index = buttons.indexOf(element);
  if (event.key === 'ArrowDown') buttons[(index + 1) % buttons.length]?.focus();
  if (event.key === 'ArrowUp') buttons[(index + buttons.length - 1) % buttons.length]?.focus();
  if (event.key === 'Home') buttons[0]?.focus();
  if (event.key === 'End') buttons.at(-1)?.focus();
  if (event.key === 'ArrowRight' && item.children) {
    openFolder(panel, item, element);
    void nextTick(() => {
      const child = panels.value[panel.depth + 1];
      if (child && child.parentId === panel.id) buttonsOf(child)[0]?.focus();
    });
  }
  if (event.key === 'ArrowLeft' && panel.anchorKey) {
    const anchorKey = panel.anchorKey;
    const parentPanel = panels.value[panel.depth - 1];
    trimPanels(panel.depth);
    if (parentPanel) {
      void nextTick(() => {
        panelEls.get(parentPanel.id)?.querySelector<HTMLButtonElement>('[data-key="' + CSS.escape(anchorKey) + '"]')?.focus();
      });
    }
  }
}

function onMenuDragOver(event: DragEvent, panel: PanelState): void {
  if (!isBookmarkDrag(event)) return;
  if ((event.target as Element | null)?.closest?.('button')) {
    panel.dropInside = false;
    return;
  }
  if (!panel.folderKey) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  panel.dropInside = true;
}

function onMenuDragLeave(event: DragEvent, panel: PanelState): void {
  const element = event.currentTarget as HTMLElement;
  if (element.contains(event.relatedTarget as Node | null)) return;
  panel.dropInside = false;
}

function onMenuDrop(event: DragEvent, panel: PanelState): void {
  if (!isBookmarkDrag(event) || (event.target as Element | null)?.closest?.('button')) return;
  panel.dropInside = false;
  if (!panel.folderKey) return;
  event.preventDefault();
  const key = dragKeyOf(event);
  if (!key || key === panel.folderKey) return;
  cancelDragOpen();
  act('drop', { key, targetKey: panel.folderKey, position: 'inside' });
}

function onMenuScroll(panel: PanelState): void {
  trimPanels(panel.depth + 1);
}

function barDropPosition(clientX: number): { targetKey?: string; position: string; x: number | null } {
  for (const item of barItems.value) {
    if (clientX < (item.left + item.right) / 2) return { targetKey: item.key, position: 'before', x: item.left };
  }
  const last = barItems.value.at(-1);
  return last ? { targetKey: last.key, position: 'after', x: last.right } : { position: 'root', x: null };
}

function onBarDragOver(event: DragEvent): void {
  if (!isBookmarkDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  clearFolderPanel();
  barIndicatorX.value = barDropPosition(event.clientX).x;
}

function onBarDragLeave(event: DragEvent): void {
  const element = event.currentTarget as HTMLElement;
  if (element.contains(event.relatedTarget as Node | null)) return;
  barIndicatorX.value = null;
}

function onBarDrop(event: DragEvent): void {
  event.preventDefault();
  event.stopPropagation();
  const key = dragKeyOf(event);
  barIndicatorX.value = null;
  if (!key) return;
  const target = barDropPosition(event.clientX);
  const drop = target.position === 'root'
    ? { position: 'root' }
    : { targetKey: target.targetKey, position: target.position };
  act('drop', { key, ...drop });
}

function onBarClick(): void {
  if (!draggingKey) act('close');
}

function switchFolder(folderId: string): void {
  cancelDragOpen();
  activeFolder = folderId;
  act('switch', folderId);
}

// 拖动离开文件夹后收起当前菜单，保留书签栏投放层以继续接收拖动。
function clearFolderPanel(): void {
  if (!panels.value.length && !activeFolder) return;
  cancelDragOpen();
  activeFolder = '';
  pinnedFolder = '';
  trimPanels(0);
}

function onFolderEnter(folder: BookmarkPopupFolder): void {
  if (renamingKey.value || draggingKey || externalDragKey || activeFolder === folder.id) return;
  switchFolder(folder.id);
}

function onFolderClick(folder: BookmarkPopupFolder): void {
  if (draggingKey || externalDragKey) return;
  // 悬停已切换过文件夹时，首次点击只固定并保留该菜单；再次点击同一文件夹才收起。
  if (pinnedFolder === folder.id && activeFolder === folder.id) {
    act('close');
    return;
  }
  pinnedFolder = folder.id;
  if (activeFolder !== folder.id) switchFolder(folder.id);
}

function onFolderDragOver(event: DragEvent, folder: BookmarkPopupFolder): void {
  if (!isBookmarkDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  barIndicatorX.value = null;
  if (renamingKey.value || activeFolder === folder.id) return;
  switchFolder(folder.id);
}

function onFolderDrop(event: DragEvent, folder: BookmarkPopupFolder): void {
  event.preventDefault();
  event.stopPropagation();
  const key = dragKeyOf(event);
  barIndicatorX.value = null;
  if (key && key !== folder.id) act('drop', { key, targetKey: folder.id, position: 'inside' });
}

function startRename(key: string): void {
  const item = findItem(key);
  if (!item) return;
  const target = buttonOf(key);
  renameWidth.value = Math.max(120, target ? target.getBoundingClientRect().width : 120);
  renameOriginal = item.title;
  renameValue.value = item.title;
  renamingKey.value = key;
  void nextTick(() => {
    const input = document.querySelector<HTMLInputElement>('.bookmark-inline-editor input');
    input?.focus();
    input?.select();
  });
}

function finishRename(save: boolean): void {
  const key = renamingKey.value;
  if (!key) return;
  const value = renameValue.value.trim();
  const original = renameOriginal;
  renamingKey.value = null;
  if (save && value && value !== original) act('rename', { key, title: value });
  void nextTick(() => buttonOf(key)?.focus());
}

function onRenameKeydown(event: KeyboardEvent): void {
  if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  finishRename(event.key === 'Enter');
}

function onDocumentClick(event: MouseEvent): void {
  if (event.target === document.body || event.target === document.documentElement) act('close');
}

function onDocumentDragOver(event: DragEvent): void {
  if (!isBookmarkDrag(event)) return;
  const target = event.target;
  if (target instanceof Element && target.closest('.folder-target, .bookmark-menu, .bar-drop')) return;
  clearFolderPanel();
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || renamingKey.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    act('close');
    return;
  }
  if (event.target !== document.body || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const rootPanel = panels.value[0];
  if (!rootPanel) return;
  const buttons = buttonsOf(rootPanel);
  if (buttons.length) buttons[event.key === 'ArrowUp' || event.key === 'End' ? buttons.length - 1 : 0]?.focus();
}

window.bookmarkPopup.onItems((payload: BookmarkPopupPayload) => {
  if (Array.isArray(payload.barItems)) barItems.value = payload.barItems;
  if (payload.bar && !bar.value) bar.value = payload.bar;
  if (typeof payload.folderId === 'string') currentFolderId = payload.folderId;
  if (Array.isArray(payload.folders)) {
    folderTargets.value = payload.folders;
    activeFolder = payload.folders.find(folder => folder.left === payload.x)?.id ?? '';
    pinnedFolder = activeFolder;
  }
  if (typeof payload.dragKey === 'string' && payload.dragKey) {
    externalDragKey = payload.dragKey;
    document.body.classList.add('is-bookmark-dragging');
  }
  renamingKey.value = null;
  trimPanels(0);
  addPanel({
    items: payload.items,
    x: payload.x,
    y: payload.y,
    depth: 0,
    folderKey: currentFolderId,
    anchorKey: '',
    anchorTitle: '',
    anchorRect: null,
    parentId: 0,
  });
});

window.bookmarkPopup.onRename(startRename);

window.bookmarkPopup.onRenamed(({ key, title }) => {
  const item = findItem(key);
  if (item) item.title = title;
});

window.bookmarkPopup.onRemoved(key => {
  for (let index = 0; index < panels.value.length; index++) {
    if (!panels.value[index].items.some(item => item.key === key)) continue;
    trimPanels(index + 1);
    const items = panels.value[index]?.items;
    const position = items ? items.findIndex(item => item.key === key) : -1;
    if (items && position >= 0) items.splice(position, 1);
    if (renamingKey.value === key) renamingKey.value = null;
    return;
  }
});

onMounted(() => {
  document.title = t('bookmark.menu.title');
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onDocumentKeydown);
  document.addEventListener('dragover', onDocumentDragOver);
  document.addEventListener('dragend', endDrag);
});

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('keydown', onDocumentKeydown);
  document.removeEventListener('dragover', onDocumentDragOver);
  document.removeEventListener('dragend', endDrag);
  cancelDragOpen();
  document.body.classList.remove('is-bookmark-dragging');
});
</script>

<template>
  <div v-if="bar" class="bar-drop" :style="barDropStyle" @dragover="onBarDragOver" @dragleave="onBarDragLeave" @drop="onBarDrop" @click="onBarClick"></div>
  <div v-if="bar" class="bar-drop-indicator" :style="barIndicatorStyle"></div>
  <div
    v-for="folder in folderTargets"
    :key="folder.id"
    class="folder-target"
    :style="rectStyle(folder)"
    @mouseenter="onFolderEnter(folder)"
    @click="onFolderClick(folder)"
    @dragover="onFolderDragOver($event, folder)"
    @drop="onFolderDrop($event, folder)"
  ></div>
  <div
    v-for="panel in panels"
    :key="panel.id"
    :ref="el => setPanelEl(panel.id, el)"
    class="bookmark-menu"
    role="menu"
    :aria-label="panel.anchorTitle || t('bookmark.menu.label')"
    :data-drop="panel.dropInside ? 'inside' : undefined"
    :style="panelStyle(panel)"
    @dragover="onMenuDragOver($event, panel)"
    @dragleave="onMenuDragLeave($event, panel)"
    @drop="onMenuDrop($event, panel)"
    @scroll="onMenuScroll(panel)"
  >
    <p v-if="!panel.items.length" class="bookmark-menu-empty">{{ t('bookmark.menu.emptyFolder') }}</p>
    <template v-for="item in panel.items" :key="item.key">
      <form
        v-if="renamingKey === item.key"
        class="bookmark-inline-editor"
        :style="{ width: renameWidth + 'px' }"
        @submit.prevent="finishRename(true)"
        @contextmenu.stop
      >
        <img :src="faviconOf(item)" alt="" draggable="false" @error="onIconError">
        <input
          v-model="renameValue"
          type="text"
          maxlength="256"
          :aria-label="t('bookmark.inline.name')"
          autocomplete="off"
          @keydown="onRenameKeydown"
          @blur="finishRename(true)"
        >
      </form>
      <button
        v-else
        type="button"
        role="menuitem"
        draggable="true"
        :data-key="item.key"
        :data-drop="dropMarks[item.key]"
        :title="itemTitle(item)"
        :aria-haspopup="item.children ? 'menu' : undefined"
        :aria-expanded="item.children ? (isExpanded(panel, item) ? 'true' : 'false') : undefined"
        @mouseenter="onItemHover(panel, item, $event)"
        @click="onItemClick(panel, item, $event)"
        @auxclick="onItemAux(item, $event)"
        @contextmenu="onItemContext(item, $event)"
        @dragstart="onItemDragStart($event, panel, item)"
        @dragend="endDrag"
        @dragover="onItemDragOver($event, panel, item)"
        @dragleave="onItemDragLeave($event, item)"
        @drop="onItemDrop($event, item)"
        @keydown="onItemKeydown($event, panel, item)"
      >
        <img :src="faviconOf(item)" alt="" draggable="false" @error="onIconError">
        <span class="menu-label">{{ item.title }}</span>
        <span v-if="item.children" class="submenu-arrow" aria-hidden="true">›</span>
      </button>
    </template>
  </div>
</template>

<style>
/* 透明弹层依赖更高的选择器优先级覆盖 base.css 的 html 背景，避免开发态样式注入顺序改变导致全窗白屏。 */
html:root, html body, #app { background: transparent; }
.bar-drop { position: fixed; cursor: default; }
.bar-drop-indicator { position: fixed; display: none; width: 2px; border-radius: 1px; background: var(--green); pointer-events: none; transform: translateX(-1px); box-shadow: var(--insert-line-halo); }
.folder-target { position: fixed; background: #00000001; border-radius: 5px; }
.folder-target:hover { background: color-mix(in srgb, var(--green) 12%, transparent); }
.is-bookmark-dragging .folder-target:hover { background: #00000001; }
.bookmark-menu { position: fixed; width: min(290px, calc(100vw - 16px)); max-height: calc(100vh - 16px); overflow-y: auto; scrollbar-width: none; margin: 0; padding: 5px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); box-shadow: 0 8px 30px #00000026; }
.bookmark-menu button { position: relative; display: flex; align-items: center; gap: 9px; width: 100%; min-height: 32px; border-radius: 5px; padding: 7px 9px; font-size: calc(12px * var(--ui-font-scale, 1)); text-align: left; }
.bookmark-menu button[data-drop="before"]::before, .bookmark-menu button[data-drop="after"]::after { content: ""; position: absolute; left: 6px; right: 6px; height: 2px; border-radius: 1px; background: var(--green); box-shadow: var(--insert-line-halo); pointer-events: none; z-index: 1; }
.bookmark-menu button[data-drop="before"]::before { top: -1px; }
.bookmark-menu button[data-drop="after"]::after { bottom: -1px; }
.bookmark-menu button:hover, .bookmark-menu button[aria-expanded="true"] { background: var(--hover); }
.bookmark-menu button:focus-visible { outline-offset: -2px; background: var(--hover); }
.bookmark-menu .bookmark-inline-editor { display: flex; align-items: center; gap: 9px; min-height: 32px; margin: 0; padding: 4px 9px; font-size: calc(12px * var(--ui-font-scale, 1)); }
.bookmark-menu .bookmark-inline-editor input { flex: 1; min-width: 0; width: 0; padding: 2px 4px; border: 1px solid var(--focus); border-radius: 3px; outline: 1px solid var(--focus); background: var(--input); color: var(--text); font: inherit; }
.bookmark-menu img { width: 16px; height: 16px; flex: none; object-fit: contain; pointer-events: none; }
.bookmark-menu .menu-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; pointer-events: none; }
.bookmark-menu .submenu-arrow { flex: none; color: var(--muted); }
.bookmark-menu-empty { margin: 0; padding: 10px 12px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
[data-drop="inside"] { outline: 2px solid var(--focus); outline-offset: -2px; background: var(--hover); }
.bookmark-menu[data-drop="inside"] { outline: none; background: var(--surface); }
.bookmark-menu[data-drop="inside"]::after { content: ""; display: block; height: 2px; margin: 2px 6px 0; border-radius: 1px; background: var(--green); box-shadow: var(--insert-line-halo); }
</style>
