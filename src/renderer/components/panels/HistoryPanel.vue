<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { bridge, type HistoryRow } from '../../api/bridge';
import { language, t } from '../../i18n';
import PageWidthToggle from '../PageWidthToggle.vue';

const locale = computed(() => (language.value === 'zh-CN' ? 'zh-CN' : 'en-US'));
const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }));
const timeFormat = computed(() => new Intl.DateTimeFormat(locale.value, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
const panelOpen = computed(() => state.panel === 'history');
const searchRef = ref<HTMLInputElement>();
const clearRef = ref<HTMLButtonElement>();
const cancelClearRef = ref<HTMLButtonElement>();
const bulkDeleteRef = ref<HTMLButtonElement>();
const deleteCancelRef = ref<HTMLButtonElement>();
const query = ref('');
type HistoryRange = 'all' | '15m' | '1h' | '24h' | '7d' | '4w' | 'custom';
const rangeOptions = computed<{ value: HistoryRange; label: string }[]>(() => [
  { value: 'all', label: t('history.range.all') },
  { value: '15m', label: t('history.range.15m') },
  { value: '1h', label: t('history.range.1h') },
  { value: '24h', label: t('history.range.24h') },
  { value: '7d', label: t('history.range.7d') },
  { value: '4w', label: t('history.range.4w') },
  { value: 'custom', label: t('history.range.custom') },
]);
const range = ref<HistoryRange>('all');
const fromDate = ref('');
const toDate = ref('');
const rows = ref<HistoryRow[]>([]);
const selected = ref<Set<number>>(new Set());
const hasMore = ref(false);
const loading = ref(false);
const statusMessage = ref('');
const confirmOpen = ref(false);
const deleteOpen = ref(false);
const pendingIds = ref<number[]>([]);
const offset = ref(0);
let request = 0;
let lastRevision: number | undefined;

interface HistoryGroup {
  key: string;
  label: string;
  rows: HistoryRow[];
}

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return date.getFullYear() + '-' + date.getMonth() + '-' + date.getDate();
}

function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(date);
  target.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - target.getTime()) / 86400000);
  if (days === 0) return t('history.today');
  if (days === 1) return t('history.yesterday');
  return new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'long', day: 'numeric' }).format(date);
}

const groups = computed<HistoryGroup[]>(() => {
  const result: HistoryGroup[] = [];
  for (const row of rows.value) {
    const key = dayKey(row.visitedAt);
    let group = result.at(-1);
    if (!group || group.key !== key) {
      group = { key, label: dayLabel(row.visitedAt), rows: [] };
      result.push(group);
    }
    group.rows.push(row);
  }
  return result;
});

const selectedRows = computed(() => rows.value.filter(row => selected.value.has(row.id)));
const selectedCount = computed(() => selectedRows.value.length);
const allChecked = computed(() => rows.value.length > 0 && selectedCount.value === rows.value.length);
const allIndeterminate = computed(() => selectedCount.value > 0 && !allChecked.value);
const selectionText = computed(() => selectedCount.value ? t('history.selectedCount', { count: selectedCount.value }) : t('history.noneSelected'));
const emptyHidden = computed(() => rows.value.length > 0 || !showEmpty.value);
const showEmpty = ref(false);
const rangeActive = computed(() => range.value !== 'all' && !(range.value === 'custom' && !fromDate.value && !toDate.value));
const emptyText = computed(() => query.value.trim() || rangeActive.value ? t('history.emptyNoMatch') : t('history.empty'));

function clearSelection(): void {
  selected.value = new Set();
}

function pruneSelection(): void {
  const valid = new Set(rows.value.map(row => row.id));
  const next = new Set([...selected.value].filter(id => valid.has(id)));
  if (next.size !== selected.value.size) selected.value = next;
}

function closeConfirms(): void {
  confirmOpen.value = false;
  deleteOpen.value = false;
  pendingIds.value = [];
}

async function load(reset: boolean): Promise<void> {
  const token = ++request;
  if (reset) {
    offset.value = 0;
    hasMore.value = false;
    showEmpty.value = false;
  }
  loading.value = true;
  const result = await bridge.manageHistory('list', {
    query: query.value,
    offset: offset.value,
    range: range.value,
    ...(range.value === 'custom' ? { from: fromDate.value, to: toDate.value } : {}),
  });
  if (token !== request || !panelOpen.value) return;
  loading.value = false;
  if (result.error) {
    statusMessage.value = result.error;
    rows.value = [];
    clearSelection();
    showEmpty.value = false;
    return;
  }
  statusMessage.value = '';
  const page = result.rows ?? [];
  rows.value = reset ? page : [...rows.value, ...page];
  pruneSelection();
  offset.value += page.length;
  hasMore.value = Boolean(result.hasMore);
  showEmpty.value = rows.value.length === 0;
}

async function changeHistory(action: string, value?: unknown): Promise<boolean> {
  const result = await bridge.manageHistory(action, value);
  if (panelOpen.value && result.error) {
    statusMessage.value = result.error;
    return false;
  }
  return true;
}

watch(
  () => [state.panel, state.historyRevision, state.historyMessage] as const,
  ([panel, revision, message], previous) => {
    const open = panel === 'history';
    const wasOpen = previous?.[0] === 'history';
    if (!open) {
      if (wasOpen) {
        request++;
        closeConfirms();
        clearSelection();
        loading.value = false;
      }
      return;
    }
    statusMessage.value = message;
    if (!wasOpen) {
      closeConfirms();
      clearSelection();
    }
    if (!wasOpen || lastRevision !== revision) void load(true);
    if (!wasOpen) void nextTick(() => searchRef.value?.focus());
    lastRevision = revision;
  },
  { immediate: true },
);

function onSearch(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
  closeConfirms();
  clearSelection();
  void load(true);
}

function changeRange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value as HistoryRange;
  if (!rangeOptions.value.some(option => option.value === value)) return;
  range.value = value;
  if (value !== 'custom') {
    fromDate.value = '';
    toDate.value = '';
  }
  closeConfirms();
  clearSelection();
  void load(true);
}

function changeDate(event: Event, field: 'from' | 'to'): void {
  const value = (event.target as HTMLInputElement).value;
  if (field === 'from') fromDate.value = value;
  else toDate.value = value;
  closeConfirms();
  clearSelection();
  void load(true);
}

function onSelectAll(event: Event): void {
  deleteOpen.value = false;
  selected.value = (event.target as HTMLInputElement).checked ? new Set(rows.value.map(row => row.id)) : new Set();
}

function onRowCheck(event: Event, id: number): void {
  const next = new Set(selected.value);
  if ((event.target as HTMLInputElement).checked) next.add(id);
  else next.delete(id);
  selected.value = next;
  deleteOpen.value = false;
}

function showClearConfirm(): void {
  deleteOpen.value = false;
  pendingIds.value = [];
  confirmOpen.value = true;
  void nextTick(() => cancelClearRef.value?.focus());
}

function cancelClear(): void {
  confirmOpen.value = false;
  void nextTick(() => clearRef.value?.focus());
}

async function acceptClear(): Promise<void> {
  confirmOpen.value = false;
  void nextTick(() => clearRef.value?.focus());
  const ok = await changeHistory('clear');
  if (ok) clearSelection();
}

function showBulkDelete(): void {
  const ids = selectedRows.value.map(row => row.id);
  if (!ids.length) return;
  confirmOpen.value = false;
  pendingIds.value = ids;
  deleteOpen.value = true;
  void nextTick(() => deleteCancelRef.value?.focus());
}

function cancelBulkDelete(): void {
  deleteOpen.value = false;
  pendingIds.value = [];
  void nextTick(() => bulkDeleteRef.value?.focus());
}

async function acceptBulkDelete(): Promise<void> {
  const ids = pendingIds.value;
  deleteOpen.value = false;
  pendingIds.value = [];
  if (!ids.length) return;
  const ok = await changeHistory('remove-many', ids);
  if (ok) clearSelection();
}

async function openSelected(): Promise<void> {
  const ids = selectedRows.value.map(row => row.id);
  if (!ids.length) return;
  const ok = await changeHistory('open-many', ids);
  if (ok) clearSelection();
}

function removeRow(id: number): void {
  void changeHistory('remove', id);
}

function openRow(id: number): void {
  void changeHistory('open', id);
}
</script>

<template>
  <section id="history-panel" :hidden="!panelOpen">
    <div class="page-shell">
    <header class="history-topbar">
      <div class="history-title">
        <span class="history-title-icon" aria-hidden="true">
          <svg class="lucide-icon" viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
        </span>
        <h1>{{ t('history.title') }}</h1>
      </div>
      <div class="history-actions">
        <button id="history-clear" ref="clearRef" type="button" class="icon history-delete" :title="t('history.clear')" :aria-label="t('history.clear')" @click="showClearConfirm">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>
        </button>
        <PageWidthToggle />
        <button id="dismiss-history" type="button" class="icon" :title="t('history.close')" :aria-label="t('history.close')" @click="act('history')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </header>
    <div id="history-confirm" class="history-confirm" :hidden="!confirmOpen">
      <span>{{ t('history.clearConfirm') }}</span>
      <button id="history-confirm-clear" type="button" class="icon history-delete" :title="t('history.confirmClear')" :aria-label="t('history.confirmClear')" @click="acceptClear">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>
      </button>
      <button id="history-cancel-clear" ref="cancelClearRef" type="button" class="icon" :title="t('history.cancelClear')" :aria-label="t('history.cancelClear')" @click="cancelClear">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <label class="field history-search">
      <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
      <input
        id="history-search"
        ref="searchRef"
        type="search"
        :aria-label="t('history.search')"
        :placeholder="t('history.searchPlaceholder')"
        autocomplete="off"
        :value="query"
        @input="onSearch"
      >
    </label>
    <div class="history-range-bar">
      <select id="history-range" class="history-range-select" :value="range" :aria-label="t('history.range.label')" :title="t('history.range.label')" @change="changeRange">
        <option v-for="option in rangeOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select>
      <div v-if="range === 'custom'" class="history-range-dates">
        <input
          id="history-date-from"
          type="date"
          :value="fromDate"
          :max="toDate || undefined"
          :aria-label="t('history.dateFrom')"
          :title="t('history.dateFrom')"
          @change="changeDate($event, 'from')"
        >
        <span aria-hidden="true">–</span>
        <input
          id="history-date-to"
          type="date"
          :value="toDate"
          :min="fromDate || undefined"
          :aria-label="t('history.dateTo')"
          :title="t('history.dateTo')"
          @change="changeDate($event, 'to')"
        >
      </div>
    </div>
    <div id="history-selection" class="history-controls" :hidden="!rows.length">
      <label><input id="history-select-all" type="checkbox" :checked="allChecked" :indeterminate.prop="allIndeterminate" @change="onSelectAll">{{ t('history.selectAll') }}</label>
      <span id="history-selection-count" role="status">{{ selectionText }}</span>
      <div class="history-selection-actions">
        <button id="history-bulk-open" type="button" class="icon" :title="t('history.openSelected')" :aria-label="t('history.openSelected')" :disabled="!selectedCount" @click="openSelected">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h6"/></svg>
        </button>
        <button id="history-bulk-delete" ref="bulkDeleteRef" type="button" class="icon history-delete" :title="t('history.deleteSelected')" :aria-label="t('history.deleteSelected')" :disabled="!selectedCount" @click="showBulkDelete">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
        </button>
      </div>
    </div>
    <div id="history-bulk-confirm" class="history-confirm" :hidden="!deleteOpen">
      <span>{{ t('history.deleteConfirm', { count: pendingIds.length }) }}</span>
      <button id="history-bulk-delete-accept" type="button" class="icon history-delete" :title="t('common.confirmDelete')" :aria-label="t('common.confirmDelete')" @click="acceptBulkDelete">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
      </button>
      <button id="history-bulk-delete-cancel" ref="deleteCancelRef" type="button" class="icon" :title="t('common.cancelDelete')" :aria-label="t('common.cancelDelete')" @click="cancelBulkDelete">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <p id="history-status" role="status" :hidden="!statusMessage">{{ statusMessage }}</p>
    <p id="history-empty" :hidden="emptyHidden">{{ emptyText }}</p>
    <div id="history-list" class="history-groups">
      <section v-for="group in groups" :key="group.key" class="history-group">
        <div class="history-group-heading">
          <h2>{{ group.label }}</h2>
          <span>{{ t('history.groupCount', { count: group.rows.length }) }}</span>
        </div>
        <div class="history-group-list">
          <article v-for="row in group.rows" :key="row.id" class="bookmark-row history-row" :class="{ 'is-selected': selected.has(row.id) }">
            <input
              class="bookmark-check history-check"
              type="checkbox"
              :checked="selected.has(row.id)"
              :aria-label="t('history.selectLabel') + row.title"
              @change="onRowCheck($event, row.id)"
            >
            <div class="history-main">
              <button type="button" class="bookmark-title" :title="row.title" @click="openRow(row.id)">
                <span>{{ row.title }}</span>
              </button>
              <p :title="row.url">{{ row.url }}</p>
            </div>
            <time :datetime="new Date(row.visitedAt).toISOString()" :title="dateFormat.format(new Date(row.visitedAt))">{{ timeFormat.format(new Date(row.visitedAt)) }}</time>
            <button type="button" class="icon history-delete" :title="t('history.deleteLabel') + row.title" :aria-label="t('history.deleteLabel') + row.title" @click="removeRow(row.id)">
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
            </button>
          </article>
        </div>
      </section>
    </div>
    <button id="history-more" type="button" :title="t('history.loadMore')" :aria-label="t('history.loadMore')" :hidden="!hasMore || loading" :disabled="loading" @click="load(false)">
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>
    </div>
  </section>
</template>
