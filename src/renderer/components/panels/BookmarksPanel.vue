<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { act, onBookmarkCommand, state } from '../../store/browser';
import {
  bookmarkKey,
  bookmarkUi,
  folderMap,
  folderPath,
  resetBookmarkSelection,
  selectFolder,
} from '../../store/bookmarks';
import type { BookmarkItem } from '../../api/bridge';
import { useSyncUpdate } from '../../utils/sync';
import { t } from '../../i18n';
import PageWidthToggle from '../PageWidthToggle.vue';
import defaultBookmarkIcon from '../../../../assets/icons/default-bookmark.svg';
import folderIcon from '../../../../assets/icons/default-folder.svg';
import {
  clearBookmarkDrop,
  onBookmarkDragLeave,
  onBookmarkDragOver,
  onBookmarkDragStart,
  onBookmarkDrop,
} from '../../utils/drag';

const panelOpen = computed(() => state.panel === 'bookmarks');
const folders = computed(() => folderMap(state.bookmarks));
const favicons = computed(() => new Map((state.favicons ?? []).map(item => [item.url, item.favicon])));
const showLinkResults = ref(false);
const resultFilter = ref<'all' | 'invalid' | 'unknown' | 'valid'>('all');
const visible = computed<BookmarkItem[]>(() => {
  const keyword = bookmarkUi.search.trim().toLocaleLowerCase();
  const items = showLinkResults.value ? checkedItems.value.filter(item =>
    resultFilter.value === 'all' || linkResults.value.get(item.url as string)?.status === resultFilter.value) : state.bookmarks;
  return items.filter(item => keyword
    ? (item.title + ' ' + (item.url ?? '')).toLocaleLowerCase().includes(keyword)
    : showLinkResults.value || item.parentId === bookmarkUi.folder);
});
const trail = computed(() => folderPath(bookmarkUi.folder, folders.value));
const selectionSize = computed(() => bookmarkUi.selection.size);
const allChecked = computed(() => Boolean(visible.value.length) && visible.value.every(item => bookmarkUi.selection.has(bookmarkKey(item))));
const allIndeterminate = computed(() => !allChecked.value && bookmarkUi.selection.size > 0);
const emptyText = computed(() => bookmarkUi.search.trim() ? t('bookmarksPanel.emptyNoMatch') : showLinkResults.value ? t('bookmarksPanel.emptyResult') : t('bookmarksPanel.empty'));
const deletingInvalid = ref(false);
const deleteMessage = computed(() => deletingInvalid.value
  ? t('bookmarksPanel.clearInvalidConfirm', { count: bookmarkUi.pendingDelete.length })
  : t('bookmarksPanel.deleteConfirm', { count: bookmarkUi.pendingDelete.length }));
const linkResults = computed(() => new Map(state.bookmarkLinkCheck.results.map(result => [result.url, result])));
const checkedItems = computed(() => state.bookmarks.filter(item => item.url && linkResults.value.has(item.url)));
const resultFilters = computed(() => [
  { value: 'all' as const, label: t('bookmarksPanel.filter.all'), count: checkedItems.value.length },
  { value: 'invalid' as const, label: t('bookmarksPanel.filter.invalid'), count: checkedItems.value.filter(item => linkResults.value.get(item.url as string)?.status === 'invalid').length },
  { value: 'unknown' as const, label: t('bookmarksPanel.filter.unknown'), count: checkedItems.value.filter(item => linkResults.value.get(item.url as string)?.status === 'unknown').length },
  { value: 'valid' as const, label: t('bookmarksPanel.filter.valid'), count: checkedItems.value.filter(item => linkResults.value.get(item.url as string)?.status === 'valid').length },
]);
const invalidKeys = computed(() => state.bookmarks.filter(item => item.url && linkResults.value.get(item.url)?.status === 'invalid').map(item => item.url as string));
const linkSummary = computed(() => {
  const check = state.bookmarkLinkCheck;
  if (check.checking) return t('bookmarksPanel.checkingLinks', { completed: check.completed, total: check.total });
  const results = state.bookmarks.flatMap(item => item.url && linkResults.value.has(item.url) ? [linkResults.value.get(item.url)!] : []);
  return t('bookmarksPanel.linkSummary', {
    total: results.length,
    invalid: invalidKeys.value.length,
    unknown: results.filter(result => result.status === 'unknown').length,
  });
});
const selectionCountText = computed(() => selectionSize.value ? t('bookmarksPanel.selectedCount', { count: selectionSize.value }) : '');
const destinationOptions = computed(() => {
  const options: { value: string; label: string }[] = [{ value: '', label: t('bookmarksPanel.allBookmarks') }];
  for (const id of folders.value.keys()) {
    const path = folderPath(id, folders.value);
    if (path.some(folder => bookmarkUi.selection.has(folder.id as string))) continue;
    options.push({ value: id, label: path.map(folder => folder.title).join(' / ') });
  }
  return options;
});

const syncUpdate = useSyncUpdate();
const listRef = ref<HTMLElement>();
const folderNameRef = ref<HTMLInputElement>();
const destinationRef = ref<HTMLSelectElement>();
const deleteCancelRef = ref<HTMLButtonElement>();

function bookmarkFavicon(item: BookmarkItem): string {
  return (item.url && favicons.value.get(item.url)) ?? item.favicon ?? defaultBookmarkIcon;
}

function onIconError(event: Event): void {
  const image = event.target as HTMLImageElement;
  image.removeAttribute('src');
  image.classList.add('favicon-fallback');
}

function pruneSelection(): void {
  if (bookmarkUi.folder && !folders.value.has(bookmarkUi.folder)) bookmarkUi.folder = undefined;
  const valid = new Set(visible.value.map(bookmarkKey));
  const next = new Set([...bookmarkUi.selection].filter(key => valid.has(key)));
  if (next.size !== bookmarkUi.selection.size) bookmarkUi.selection = next;
}

watch(
  () => [state.bookmarks, bookmarkUi.search, bookmarkUi.folder, showLinkResults.value, resultFilter.value, state.bookmarkLinkCheck.results] as const,
  pruneSelection,
);
watch(panelOpen, open => {
  if (open) pruneSelection();
}, { immediate: true });
watch(() => state.bookmarkLinkCheck.checking, (checking, previous) => {
  if (checking || !previous || !state.bookmarkLinkCheck.total) return;
  showLinkResults.value = true;
  resultFilter.value = 'all';
});

function onSearchInput(event: Event): void {
  bookmarkUi.search = (event.target as HTMLInputElement).value;
  resetBookmarkSelection();
  syncUpdate();
}

function openFolderAdd(): void {
  bookmarkUi.folderFormOpen = true;
  syncUpdate();
  void nextTick(() => folderNameRef.value?.focus());
}

function submitFolderAdd(): void {
  const input = folderNameRef.value;
  if (!input || !input.value.trim()) return;
  act('bookmark-folder-add', { title: input.value, parentId: bookmarkUi.folder });
  input.value = '';
  bookmarkUi.folderFormOpen = false;
  syncUpdate();
}

function onSelectAll(event: Event): void {
  resetBookmarkSelection();
  const checked = (event.target as HTMLInputElement).checked;
  if (checked) bookmarkUi.selection = new Set(visible.value.map(bookmarkKey));
  syncUpdate();
}

function onRowCheck(event: Event, key: string): void {
  const next = new Set(bookmarkUi.selection);
  if ((event.target as HTMLInputElement).checked) next.add(key);
  else next.delete(key);
  bookmarkUi.selection = next;
  bookmarkUi.moveFormOpen = false;
  bookmarkUi.deleteConfirmOpen = false;
  syncUpdate();
}

function cancelEdit(): void {
  bookmarkUi.editing = undefined;
  syncUpdate();
}

function showDeletion(keys: string[]): void {
  deletingInvalid.value = false;
  bookmarkUi.pendingDelete = keys;
  bookmarkUi.moveFormOpen = false;
  bookmarkUi.deleteConfirmOpen = true;
  syncUpdate();
  void nextTick(() => deleteCancelRef.value?.focus());
}

function showInvalidDeletion(): void {
  showDeletion(invalidKeys.value);
  deletingInvalid.value = true;
}

function openMoveForm(): void {
  bookmarkUi.deleteConfirmOpen = false;
  bookmarkUi.moveFormOpen = true;
  syncUpdate();
  void nextTick(() => destinationRef.value?.focus());
}

function submitMove(): void {
  const destination = destinationRef.value;
  act('bookmark-move', { keys: [...bookmarkUi.selection], parentId: destination?.value || undefined });
  resetBookmarkSelection();
  syncUpdate();
}

function acceptDelete(): void {
  act(deletingInvalid.value ? 'bookmark-clear-invalid' : 'bookmark-delete-many', { keys: [...bookmarkUi.pendingDelete] });
  bookmarkUi.pendingDelete = [];
  resetBookmarkSelection();
  syncUpdate();
}

function openItem(item: BookmarkItem): void {
  if (item.id) {
    selectFolder(item.id);
    syncUpdate();
  } else act('bookmark-open', item.url);
}

function subtitle(item: BookmarkItem): string {
  const base = item.url ?? t('bookmarksPanel.folder');
  if (item.parentId && (bookmarkUi.search.trim() || showLinkResults.value)) {
    return folderPath(item.parentId, folders.value).map(folder => folder.title).join(' / ') + ' · ' + base;
  }
  return base;
}

function startEdit(item: BookmarkItem): void {
  bookmarkUi.editing = bookmarkKey(item);
  syncUpdate();
  void nextTick(() => {
    const input = listRef.value?.querySelector<HTMLInputElement>('.bookmark-editor input');
    input?.select();
  });
}

function submitEdit(event: Event, item: BookmarkItem, key: string): void {
  const form = event.currentTarget as HTMLFormElement;
  const inputs = form.querySelectorAll<HTMLInputElement>('input');
  const title = inputs[0];
  const url = item.url ? inputs[1] : undefined;
  if (!title || !title.value.trim()) return;
  bookmarkUi.editing = undefined;
  syncUpdate();
  act('bookmark-edit', { key, title: title.value, url: url?.value ?? '' });
}

onBookmarkCommand(command => {
  if (command.action === 'rename') return;
  const key = command.key ?? '';
  const item = state.bookmarks.find(entry => bookmarkKey(entry) === key);
  selectFolder(command.action === 'folder' ? command.parentId : item?.parentId);
  if (command.action === 'folder') {
    bookmarkUi.folderFormOpen = true;
    syncUpdate();
    void nextTick(() => folderNameRef.value?.focus());
  }
  if (!item) return;
  if (command.action === 'edit') startEdit(item);
  if (command.action === 'delete') showDeletion([key]);
  if (command.action === 'move') {
    bookmarkUi.selection = new Set(bookmarkUi.selection).add(key);
    openMoveForm();
  }
});
</script>

<template>
  <section id="bookmark-panel" :hidden="!panelOpen">
    <div class="page-shell">
    <div class="downloads-heading">
      <h1>{{ t('bookmarksPanel.title') }}</h1>
      <div class="bookmark-actions">
        <button id="bookmark-folder-add" class="icon" :title="t('bookmarksPanel.newFolder')" :aria-label="t('bookmarksPanel.newFolder')" @click="openFolderAdd">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2ZM12 10v6m-3-3h6"/></svg>
        </button>
        <button id="bookmark-import" class="icon" :title="t('bookmarksPanel.import')" :aria-label="t('bookmarksPanel.import')" @click="act('bookmark-import')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 15v5h14v-5"/></svg>
        </button>
        <button id="bookmark-export" class="icon" :title="t('bookmarksPanel.export')" :aria-label="t('bookmarksPanel.export')" @click="act('bookmark-export')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m-4 4 4-4 4 4M5 15v5h14v-5"/></svg>
        </button>
        <button
          id="bookmark-sync-icons"
          class="icon"
          :title="state.bookmarkIconSyncing ? t('bookmarksPanel.syncingIcons') : t('bookmarksPanel.syncIcons')"
          :aria-label="state.bookmarkIconSyncing ? t('bookmarksPanel.syncingIconsLabel') : t('bookmarksPanel.syncIcons')"
          :aria-busy="state.bookmarkIconSyncing"
          :disabled="state.bookmarkIconSyncing || !state.bookmarks.some(item => item.url && !item.favicon)"
          @click="act('bookmark-sync-icons')"
        >
          <svg class="lucide-icon" :class="{ 'bookmark-syncing': state.bookmarkIconSyncing }" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.6-2L20 8M4 16l2.3 3A7 7 0 0 0 17.9 17"/></svg>
        </button>
        <button
          id="bookmark-check-links" class="icon" :title="t('bookmarksPanel.checkLinks')" :aria-label="t('bookmarksPanel.checkLinks')"
          :aria-busy="state.bookmarkLinkCheck.checking"
          :disabled="state.bookmarkLinkCheck.checking || !state.bookmarks.some(item => item.url)"
          @click="act('bookmark-check-links')"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2"/><path d="m16 19 2 2 4-4"/></svg>
        </button>
        <button
          id="bookmark-clear-invalid" class="icon bookmark-delete" :title="t('bookmarksPanel.clearInvalid')" :aria-label="t('bookmarksPanel.clearInvalid')"
          :disabled="state.bookmarkLinkCheck.checking || !invalidKeys.length" @click="showInvalidDeletion"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 4 5 5M5 14l5 5 10-10-5-5ZM5 14l-3 7 8-2M8 17l-2 4M18 3l3-3M17 21h5"/></svg>
        </button>
        <button
          id="bookmark-show-link-results" class="icon" :title="t('bookmarksPanel.showResults')" :aria-label="t('bookmarksPanel.showResults')"
          :aria-pressed="showLinkResults" :disabled="!state.bookmarkLinkCheck.total"
          @click="showLinkResults = !showLinkResults"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="4" width="14" height="18" rx="2"/><path d="M9 4V2h6v2M9 10h6M9 14h6M9 18h4"/></svg>
        </button>
        <PageWidthToggle />
        <button id="dismiss-bookmarks" class="icon" :title="t('bookmarksPanel.close')" :aria-label="t('bookmarksPanel.close')" @click="act('bookmarks')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </div>
    <label class="field bookmark-search">
      <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
      <input
        id="bookmark-search"
        type="search"
        :aria-label="t('bookmarksPanel.search')"
        :placeholder="t('bookmarksPanel.searchPlaceholder')"
        autocomplete="off"
        :value="bookmarkUi.search"
        @input="onSearchInput"
      >
    </label>
    <div v-if="showLinkResults" id="bookmark-result-filters" role="group" :aria-label="t('bookmarksPanel.resultFilters')">
      <button type="button" class="icon" :title="t('bookmarksPanel.backToFolders')" :aria-label="t('bookmarksPanel.backToFolders')" @click="showLinkResults = false">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 5-7 7 7 7M5 12h14"/></svg>
      </button>
      <span class="bookmark-results-label">{{ t('bookmarksPanel.results') }}</span>
      <button
        v-for="filter in resultFilters" :key="filter.value" type="button"
        :aria-pressed="resultFilter === filter.value" :data-status="filter.value"
        @click="resultFilter = filter.value"
      >{{ filter.label }} <span>{{ filter.count }}</span></button>
    </div>
    <nav v-else id="bookmark-path" :aria-label="t('bookmarksPanel.path')">
      <button type="button" :aria-current="trail.length === 0 ? 'location' : undefined" @click="selectFolder(undefined)">{{ t('bookmarksPanel.allBookmarks') }}</button>
      <button
        v-for="(folder, index) in trail"
        :key="folder.id"
        type="button"
        :aria-current="index === trail.length - 1 ? 'location' : undefined"
        @click="selectFolder(folder.id)"
      >{{ folder.title }}</button>
    </nav>
    <form id="bookmark-folder-form" class="bookmark-controls" :hidden="!bookmarkUi.folderFormOpen" @submit.prevent="submitFolderAdd">
      <input id="bookmark-folder-name" ref="folderNameRef" :aria-label="t('bookmarksPanel.folderName')" :placeholder="t('bookmarksPanel.folderName')" maxlength="256" required>
      <button class="icon" :title="t('bookmarksPanel.createFolder')" :aria-label="t('bookmarksPanel.createFolder')">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
      </button>
      <button type="button" id="bookmark-folder-cancel" class="icon" :title="t('bookmarksPanel.cancelNew')" :aria-label="t('bookmarksPanel.cancelNew')" @click="bookmarkUi.folderFormOpen = false">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </form>
    <div id="bookmark-selection" class="bookmark-controls" :hidden="!visible.length">
      <label><input id="bookmark-select-all" type="checkbox" :checked="allChecked" :indeterminate.prop="allIndeterminate" @change="onSelectAll">{{ t('bookmarksPanel.selectAll') }}</label>
      <span id="bookmark-selection-count">{{ selectionCountText }}</span>
      <button id="bookmark-bulk-move" class="icon" :title="t('bookmarksPanel.moveSelected')" :aria-label="t('bookmarksPanel.moveSelected')" :disabled="!selectionSize" @click="openMoveForm">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2ZM8 13h8m-3-3 3 3-3 3"/></svg>
      </button>
      <button id="bookmark-bulk-delete" class="icon bookmark-delete" :title="t('bookmarksPanel.deleteSelected')" :aria-label="t('bookmarksPanel.deleteSelected')" :disabled="!selectionSize" @click="showDeletion([...bookmarkUi.selection])">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
      </button>
    </div>
    <form id="bookmark-move-form" class="bookmark-controls" :hidden="!bookmarkUi.moveFormOpen" @submit.prevent="submitMove">
      <label>{{ t('bookmarksPanel.moveTo') }} <select id="bookmark-destination" ref="destinationRef" :aria-label="t('bookmarksPanel.destination')">
        <option v-for="option in destinationOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select></label>
      <button class="icon" :title="t('bookmarksPanel.confirmMove')" :aria-label="t('bookmarksPanel.confirmMove')">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
      </button>
      <button type="button" id="bookmark-move-cancel" class="icon" :title="t('bookmarksPanel.cancelMove')" :aria-label="t('bookmarksPanel.cancelMove')" @click="bookmarkUi.moveFormOpen = false">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </form>
    <div id="bookmark-delete-confirm" class="bookmark-controls bookmark-destructive" :hidden="!bookmarkUi.deleteConfirmOpen">
      <span id="bookmark-delete-message">{{ deleteMessage }}</span>
      <button id="bookmark-delete-accept" class="icon bookmark-delete" :title="t('common.confirmDelete')" :aria-label="t('common.confirmDelete')" :disabled="deletingInvalid && state.bookmarkLinkCheck.checking" @click="acceptDelete">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
      </button>
      <button id="bookmark-delete-cancel" ref="deleteCancelRef" class="icon" :title="t('common.cancelDelete')" :aria-label="t('common.cancelDelete')" @click="bookmarkUi.deleteConfirmOpen = false">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <p id="bookmark-message" role="status" :hidden="!state.bookmarkMessage">{{ state.bookmarkMessage }}</p>
    <p id="bookmark-link-summary" role="status" :hidden="!state.bookmarkLinkCheck.total && !state.bookmarkLinkCheck.checking">{{ linkSummary }}</p>
    <p id="bookmark-empty" :hidden="visible.length > 0">{{ emptyText }}</p>
    <div id="bookmark-list" ref="listRef">
      <article
        v-for="item in visible"
        :key="bookmarkKey(item)"
        class="bookmark-row"
        :class="{ 'bookmark-link-invalid': item.url && linkResults.get(item.url)?.status === 'invalid' }"
        :draggable="bookmarkUi.editing !== bookmarkKey(item)"
        @dragstart="onBookmarkDragStart($event, bookmarkKey(item))"
        @dragover="onBookmarkDragOver($event, item, false)"
        @dragleave="onBookmarkDragLeave"
        @drop="onBookmarkDrop($event, bookmarkKey(item))"
        @dragend="clearBookmarkDrop"
      >
        <input
          class="bookmark-check"
          type="checkbox"
          :checked="bookmarkUi.selection.has(bookmarkKey(item))"
          :aria-label="t('bookmarksPanel.selectItem') + item.title"
          @change="onRowCheck($event, bookmarkKey(item))"
        >
        <div class="bookmark-details" :class="{ 'is-editing': bookmarkUi.editing === bookmarkKey(item) }">
          <form v-if="bookmarkUi.editing === bookmarkKey(item)" class="bookmark-editor" @submit.prevent="submitEdit($event, item, bookmarkKey(item))">
            <input :value="item.title" maxlength="256" required :aria-label="t('bookmarksPanel.titleLabel')">
            <input v-if="item.url" :value="item.url" type="url" required :aria-label="t('bookmarksPanel.urlLabel')">
            <button class="icon" :title="t('bookmarksPanel.saveEdit')" :aria-label="t('bookmarksPanel.saveEdit')">
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
            </button>
            <button type="button" class="icon" :title="t('bookmarksPanel.cancelEdit')" :aria-label="t('bookmarksPanel.cancelEdit')" @click="cancelEdit">
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
            </button>
          </form>
          <template v-else>
            <button
              type="button"
              class="bookmark-title"
              :class="{ 'bookmark-folder': Boolean(item.id) }"
              :title="item.title"
              @click="openItem(item)"
            >
              <img
                class="bookmark-favicon"
                :src="item.id ? folderIcon : bookmarkFavicon(item)"
                alt=""
                draggable="false"
                @error="item.id ? undefined : onIconError($event)"
              >
              <span>{{ item.title }}</span>
            </button>
            <p v-if="item.url || bookmarkUi.search.trim()" :title="subtitle(item)">{{ subtitle(item) }}</p>
          </template>
        </div>
        <template v-if="bookmarkUi.editing !== bookmarkKey(item)">
          <span
            v-if="item.url && linkResults.has(item.url)" class="bookmark-link-status"
            :data-status="linkResults.get(item.url)?.status" :title="linkResults.get(item.url)?.reason"
          >{{ linkResults.get(item.url)?.status === 'invalid' ? t('bookmarksPanel.filter.invalid') : linkResults.get(item.url)?.status === 'valid' ? t('bookmarksPanel.filter.valid') : t('bookmarksPanel.filter.unknown') }}</span>
          <span
            v-if="showLinkResults && item.url" class="bookmark-link-reason" :title="linkResults.get(item.url)?.reason"
          >{{ linkResults.get(item.url)?.reason }}</span>
          <button type="button" class="icon" :title="t('bookmarksPanel.edit')" :aria-label="t('bookmarksPanel.editLabel') + item.title" @click="startEdit(item)">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 3 5 5M4 20l4-1L21 6a2.8 2.8 0 0 0-4-4L4 15l-1 6Z"/></svg>
          </button>
          <button type="button" class="icon bookmark-delete" :title="t('bookmarksPanel.delete')" :aria-label="t('bookmarksPanel.deleteLabel') + item.title" @click="showDeletion([bookmarkKey(item)])">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
          </button>
        </template>
      </article>
    </div>
    </div>
  </section>
</template>
