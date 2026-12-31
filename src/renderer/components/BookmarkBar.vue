<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { act, onBookmarkCommand, onResize, state } from '../store/browser';
import { bookmarkKey } from '../store/bookmarks';
import type { BookmarkItem } from '../api/bridge';
import {
  bookmarkDragOpenDelay,
  clearBookmarkDrop,
  onBookmarkDragLeave,
  onBookmarkDragOver,
  onBookmarkDragStart,
  onBookmarkDrop,
} from '../utils/drag';
import defaultBookmarkIcon from '../../../assets/icons/default-bookmark.svg';
import folderIcon from '../../../assets/icons/default-folder.svg';
import { t } from '../i18n';

const stripRef = ref<HTMLElement>();
const rowRef = ref<HTMLElement>();
const moreRef = ref<HTMLButtonElement>();
const dropIndicatorRef = ref<HTMLDivElement>();
const start = ref(-1);
const moreHidden = ref(true);
const renamingKey = ref<string | null>(null);
const renameValue = ref('');
const renameOriginal = ref('');
const renameWidth = ref(120);
let resizeObserver: ResizeObserver | undefined;
let fitFrame = 0;
let dragKey = '';
let openFolderTimer: number | undefined;
let openFolderKey = '';
let openedFolderKey = '';

function cancelFolderOpen(): void {
  if (openFolderTimer !== undefined) {
    window.clearTimeout(openFolderTimer);
    openFolderTimer = undefined;
  }
  openFolderKey = '';
}

function showDropIndicator(position: string, rect: DOMRect): void {
  const indicator = dropIndicatorRef.value;
  if (!indicator) return;
  if (position !== 'before' && position !== 'after') {
    indicator.style.display = 'none';
    return;
  }
  indicator.style.display = 'block';
  indicator.style.left = (position === 'before' ? rect.left : rect.right) + 'px';
  indicator.style.top = rect.top + 3 + 'px';
  indicator.style.height = Math.max(0, rect.height - 6) + 'px';
}

function hideDropIndicator(): void {
  if (dropIndicatorRef.value) dropIndicatorRef.value.style.display = 'none';
}

function onShortcutDragStart(event: DragEvent, key: string): void {
  dragKey = key;
  openedFolderKey = '';
  cancelFolderOpen();
  hideDropIndicator();
  onBookmarkDragStart(event, key);
}

function onShortcutDragOver(event: DragEvent, item: BookmarkItem): void {
  onBookmarkDragOver(event, item, true);
  const key = bookmarkKey(item);
  const element = event.currentTarget as HTMLElement;
  showDropIndicator(element.dataset.drop ?? '', element.getBoundingClientRect());
  if (!item.id || !dragKey || dragKey === key || openedFolderKey === key) {
    if (openFolderKey === key) cancelFolderOpen();
    return;
  }
  if (element.dataset.drop !== 'inside') {
    if (openFolderKey === key) cancelFolderOpen();
    return;
  }
  if (openFolderKey === key) return;
  cancelFolderOpen();
  openFolderKey = key;
  openFolderTimer = window.setTimeout(() => {
    openFolderTimer = undefined;
    openFolderKey = '';
    if (!dragKey) return;
    openedFolderKey = key;
    showFolderMenu(element, { id: item.id, dragKey });
  }, bookmarkDragOpenDelay);
}

function onShortcutDragLeave(event: DragEvent): void {
  onBookmarkDragLeave(event);
  const element = event.currentTarget as HTMLElement;
  if (element.contains(event.relatedTarget as Node | null)) return;
  hideDropIndicator();
  cancelFolderOpen();
}

function onShortcutDrop(event: DragEvent, targetKey: string): void {
  cancelFolderOpen();
  hideDropIndicator();
  onBookmarkDrop(event, targetKey);
}

function onShortcutDragEnd(): void {
  dragKey = '';
  openedFolderKey = '';
  cancelFolderOpen();
  hideDropIndicator();
  clearBookmarkDrop();
  act('bookmark-drag-end');
}

const rootItems = computed(() => state.bookmarks.filter(item => !item.parentId));
const favicons = computed(() => new Map((state.favicons ?? []).map(item => [item.url, item.favicon])));

function bookmarkFavicon(item: BookmarkItem): string {
  return (item.url && favicons.value.get(item.url)) ?? item.favicon ?? defaultBookmarkIcon;
}

function onBarIconError(event: Event): void {
  const image = event.target as HTMLImageElement;
  image.removeAttribute('src');
  image.classList.add('favicon-fallback');
}

function shortcutTitle(item: BookmarkItem): string {
  return item.id ? item.title : item.title + '\n' + (item.url ?? '');
}

function isHidden(index: number): boolean {
  return start.value >= 0 && index >= start.value;
}

function fit(): void {
  const strip = stripRef.value;
  const row = rowRef.value;
  if (!strip || !row || !strip.clientWidth) return;
  const edges = Array.from(row.children, child => child.getBoundingClientRect().right);
  moreHidden.value = !edges.length || (edges[edges.length - 1] ?? 0) <= strip.getBoundingClientRect().right;
  const right = row.getBoundingClientRect().right;
  start.value = edges.findIndex(edge => edge > right);
}

function showFolderMenu(button: HTMLElement, selection: { id?: string; start?: number; dragKey?: string }): void {
  const folders = Array.from(rowRef.value?.querySelectorAll<HTMLElement>('.bookmark-folder') ?? [])
    .filter(folder => folder.checkVisibility({ visibilityProperty: true }))
    .map(folder => {
      const { left, top, right, bottom } = folder.getBoundingClientRect();
      return { id: folder.dataset.key as string, left, top, right, bottom };
    });
  const { left, bottom } = button.getBoundingClientRect();
  const strip = stripRef.value?.getBoundingClientRect();
  const barItems = Array.from(rowRef.value?.querySelectorAll<HTMLElement>('.bookmark-shortcut[data-key]') ?? [])
    .filter(element => element.checkVisibility({ visibilityProperty: true }))
    .map(element => {
      const rect = element.getBoundingClientRect();
      return { key: element.dataset.key as string, left: rect.left, right: rect.right };
    });
  act('bookmark-folder-menu', {
    ...selection, folders, barItems,
    bar: strip ? { left: strip.left, top: strip.top, right: strip.right, bottom: strip.bottom } : null,
    x: left, y: bottom,
  });
}

function onShortcutClick(item: BookmarkItem, event: MouseEvent): void {
  if (item.id) {
    showFolderMenu(event.currentTarget as HTMLElement, { id: item.id });
    return;
  }
  act(event.ctrlKey || event.metaKey || event.button === 1 ? 'bookmark-open-new' : 'bookmark-open', item.url);
}

function onShortcutContext(event: MouseEvent, item: BookmarkItem): void {
  event.preventDefault();
  event.stopPropagation();
  act('bookmark-context-menu', { key: bookmarkKey(item), x: event.clientX, y: event.clientY });
}

function onShortcutAux(event: MouseEvent, item: BookmarkItem): void {
  if (event.button !== 1 || !item.url) return;
  event.preventDefault();
  act('bookmark-open-new', item.url);
}

function onBarContext(event: MouseEvent): void {
  act('bookmark-context-menu', { x: event.clientX, y: event.clientY });
}

function onMore(): void {
  const button = moreRef.value;
  if (!button) return;
  showFolderMenu(button, { start: Number(start.value) });
}

function onRenameInput(event: Event): void {
  renameValue.value = (event.target as HTMLInputElement).value;
}

function finishRename(save: boolean): void {
  const key = renamingKey.value;
  if (!key) return;
  const value = renameValue.value.trim();
  const original = renameOriginal.value;
  renamingKey.value = null;
  if (save && value && value !== original) act('bookmark-rename', { key, title: value });
  else act('bookmark-rename-end');
}

function onRenameKeydown(event: KeyboardEvent): void {
  if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  finishRename(event.key === 'Enter');
}

function startRename(item: BookmarkItem, target: HTMLElement): void {
  if (renamingKey.value) finishRename(false);
  const key = bookmarkKey(item);
  renamingKey.value = key;
  renameOriginal.value = item.title;
  renameValue.value = item.title;
  renameWidth.value = Math.max(120, target.getBoundingClientRect().width);
  void nextTick(() => {
    const input = rowRef.value?.querySelector<HTMLInputElement>('.bookmark-inline-editor input');
    input?.focus();
    input?.select();
  });
}

onBookmarkCommand(command => {
  if (command.action !== 'rename') return;
  const key = command.key ?? '';
  const item = state.bookmarks.find(entry => bookmarkKey(entry) === key);
  const target = rowRef.value?.querySelector<HTMLElement>(`.bookmark-shortcut[data-key="${CSS.escape(key)}"]`);
  if (!item || !target) {
    act('bookmark-rename-end');
    return;
  }
  startRename(item, target);
});

function scheduleFit(): void {
  if (fitFrame) return;
  fitFrame = requestAnimationFrame(() => {
    fitFrame = 0;
    fit();
  });
}

watch(
  () => [state.bookmarks, state.favicons, state.bookmarkBarVisible] as const,
  async () => {
    await nextTick();
    scheduleFit();
  },
);

function onShellResize(): void {
  scheduleFit();
}

onMounted(() => {
  fit();
  onResize(onShellResize);
  window.addEventListener('resize', scheduleFit);
  if (stripRef.value) {
    resizeObserver = new ResizeObserver(scheduleFit);
    resizeObserver.observe(stripRef.value);
  }
});

onBeforeUnmount(() => {
  cancelAnimationFrame(fitFrame);
  window.removeEventListener('resize', scheduleFit);
  resizeObserver?.disconnect();
});
</script>

<template>
  <nav id="bookmark-bar" :aria-label="t('bookmarkBar.label')" :hidden="!state.bookmarkBarVisible" @contextmenu.prevent="onBarContext">
    <div id="bookmark-strip" ref="stripRef">
      <div id="bookmark-bar-items" ref="rowRef">
        <template v-for="(item, index) in rootItems" :key="bookmarkKey(item)">
          <form
            v-if="renamingKey === bookmarkKey(item)"
            class="bookmark-shortcut bookmark-inline-editor"
            :class="{ 'bookmark-folder': Boolean(item.id) }"
            :style="{ width: renameWidth + 'px' }"
            @submit.prevent="finishRename(true)"
            @contextmenu.stop
          >
            <img class="bookmark-favicon" :src="item.id ? folderIcon : bookmarkFavicon(item)" alt="" draggable="false">
            <input
              type="text"
              maxlength="256"
              :aria-label="t('bookmarkBar.name')"
              autocomplete="off"
              :value="renameValue"
              @input="onRenameInput"
              @keydown="onRenameKeydown"
              @blur="finishRename(true)"
            >
          </form>
          <button
            v-else
            type="button"
            class="bookmark-shortcut"
            :class="{ 'bookmark-folder': Boolean(item.id) }"
            :data-key="bookmarkKey(item)"
            :title="shortcutTitle(item)"
            :aria-haspopup="item.id ? 'menu' : undefined"
            :style="{ visibility: isHidden(index) ? 'hidden' : undefined }"
            draggable="true"
            @click="onShortcutClick(item, $event)"
            @contextmenu="onShortcutContext($event, item)"
            @auxclick="onShortcutAux($event, item)"
            @dragstart="onShortcutDragStart($event, bookmarkKey(item))"
            @dragover="onShortcutDragOver($event, item)"
            @dragleave="onShortcutDragLeave"
            @drop="onShortcutDrop($event, bookmarkKey(item))"
            @dragend="onShortcutDragEnd"
          >
            <img
              class="bookmark-favicon"
              :src="item.id ? folderIcon : bookmarkFavicon(item)"
              alt=""
              draggable="false"
              @error="item.id ? undefined : onBarIconError"
            >
            <span>{{ item.title }}</span>
          </button>
        </template>
      </div>
      <button
        id="bookmark-more"
        ref="moreRef"
        :hidden="moreHidden"
        :title="t('bookmarkBar.more')"
        :aria-label="t('bookmarkBar.more')"
        aria-haspopup="menu"
        :data-start="start"
        @click="onMore"
      >
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
      </button>
    </div>
    <div ref="dropIndicatorRef" class="bookmark-drop-indicator" aria-hidden="true"></div>
  </nav>
</template>
