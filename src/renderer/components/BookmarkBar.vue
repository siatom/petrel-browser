<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { act, onBookmarkCommand, onResize, state } from '../store/browser';
import { bookmarkKey } from '../store/bookmarks';
import type { BookmarkItem } from '../api/bridge';
import {
  clearBookmarkDrop,
  onBookmarkDragLeave,
  onBookmarkDragOver,
  onBookmarkDragStart,
  onBookmarkDrop,
} from '../utils/drag';
import defaultBookmarkIcon from '../../../assets/icons/default-bookmark.svg';
import folderIcon from '../../../assets/icons/default-folder.svg';

const stripRef = ref<HTMLElement>();
const rowRef = ref<HTMLElement>();
const moreRef = ref<HTMLButtonElement>();
const start = ref(-1);
const moreHidden = ref(true);
const renamingKey = ref<string | null>(null);
const renameValue = ref('');
const renameOriginal = ref('');
const renameWidth = ref(120);
let resizeObserver: ResizeObserver | undefined;
let resizeTarget = 0;
let resizeTimer: number | undefined;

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
  (window as unknown as { __fitLog?: unknown[] }).__fitLog?.push([
    'fit', strip?.clientWidth ?? -1, strip ? Math.round(strip.getBoundingClientRect().right) : 0,
    row?.children.length ?? -1, row ? Math.round(row.getBoundingClientRect().right) : 0, window.innerWidth,
  ]);
  if (!strip || !row || !strip.clientWidth) return;
  const edges = Array.from(row.children, child => child.getBoundingClientRect().right);
  moreHidden.value = !edges.length || (edges[edges.length - 1] ?? 0) <= strip.getBoundingClientRect().right;
  const right = row.getBoundingClientRect().right;
  start.value = edges.findIndex(edge => edge > right);
}

function showFolderMenu(button: HTMLElement, selection: { id?: string; start?: number }): void {
  const folders = Array.from(rowRef.value?.querySelectorAll<HTMLElement>('.bookmark-folder') ?? [])
    .filter(folder => folder.checkVisibility({ visibilityProperty: true }))
    .map(folder => {
      const { left, top, right, bottom } = folder.getBoundingClientRect();
      return { id: folder.dataset.key as string, left, top, right, bottom };
    });
  const { left, bottom } = button.getBoundingClientRect();
  act('bookmark-folder-menu', { ...selection, folders, x: left, y: bottom });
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

watch(
  () => [state.bookmarks, state.favicons, state.bookmarkBarVisible] as const,
  async () => {
    await nextTick();
    fit();
  },
  { deep: true },
);

function fitForResize(attempt = 0): void {
  if (stripRef.value && window.innerWidth !== resizeTarget && attempt < 100) {
    resizeTimer = window.setTimeout(() => fitForResize(attempt + 1), 10);
    return;
  }
  fit();
}

function onShellResize(width: number): void {
  (window as unknown as { __fitLog?: unknown[] }).__fitLog?.push(['signal', width, window.innerWidth]);
  resizeTarget = width;
  window.clearTimeout(resizeTimer);
  fitForResize();
}

onMounted(() => {
  (window as unknown as { __fitLog?: unknown[] }).__fitLog = [];
  fit();
  onResize(onShellResize);
  window.addEventListener('resize', fit);
  if (stripRef.value) {
    resizeObserver = new ResizeObserver(fit);
    resizeObserver.observe(stripRef.value);
  }
});

onBeforeUnmount(() => {
  window.clearTimeout(resizeTimer);
  window.removeEventListener('resize', fit);
  resizeObserver?.disconnect();
});
</script>

<template>
  <nav id="bookmark-bar" aria-label="书签栏" :hidden="!state.bookmarkBarVisible" @contextmenu.prevent="onBarContext">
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
              aria-label="书签名称"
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
            @dragstart="onBookmarkDragStart($event, bookmarkKey(item))"
            @dragover="onBookmarkDragOver($event, item, true)"
            @dragleave="onBookmarkDragLeave"
            @drop="onBookmarkDrop($event, bookmarkKey(item))"
            @dragend="clearBookmarkDrop"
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
        title="更多书签"
        aria-label="更多书签"
        aria-haspopup="menu"
        :data-start="start"
        @click="onMore"
      >
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
      </button>
    </div>
  </nav>
</template>
