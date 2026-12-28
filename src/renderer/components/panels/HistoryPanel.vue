<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { bridge, type HistoryRow } from '../../api/bridge';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const panelOpen = computed(() => state.panel === 'history');
const searchRef = ref<HTMLInputElement>();
const clearRef = ref<HTMLButtonElement>();
const cancelClearRef = ref<HTMLButtonElement>();
const query = ref('');
const rows = ref<HistoryRow[]>([]);
const hasMore = ref(false);
const loading = ref(false);
const statusMessage = ref('');
const confirmOpen = ref(false);
const offset = ref(0);
let request = 0;
let lastRevision: number | undefined;

const emptyHidden = computed(() => rows.value.length > 0 || !showEmpty.value);
const showEmpty = ref(false);
const emptyText = computed(() => query.value.trim() ? '没有匹配的历史记录' : '暂无历史记录');

async function load(reset: boolean): Promise<void> {
  const token = ++request;
  if (reset) {
    offset.value = 0;
    hasMore.value = false;
    showEmpty.value = false;
  }
  loading.value = true;
  const result = await bridge.manageHistory('list', { query: query.value, offset: offset.value });
  if (token !== request || !panelOpen.value) return;
  loading.value = false;
  if (result.error) {
    statusMessage.value = result.error;
    rows.value = [];
    showEmpty.value = false;
    return;
  }
  const page = result.rows ?? [];
  if (reset) rows.value = [];
  rows.value = reset ? page : [...rows.value, ...page];
  offset.value += page.length;
  hasMore.value = Boolean(result.hasMore);
  showEmpty.value = rows.value.length === 0;
}

async function changeHistory(action: string, id?: number): Promise<void> {
  const result = await bridge.manageHistory(action, id);
  if (panelOpen.value && result.error) statusMessage.value = result.error;
}

watch(
  () => [state.panel, state.historyRevision, state.historyMessage] as const,
  ([panel, revision, message], previous) => {
    const open = panel === 'history';
    const wasOpen = previous?.[0] === 'history';
    if (!open) {
      if (wasOpen) {
        request++;
        confirmOpen.value = false;
        loading.value = false;
      }
      return;
    }
    statusMessage.value = message;
    if (!wasOpen || lastRevision !== revision) void load(true);
    if (!wasOpen) void nextTick(() => searchRef.value?.focus());
    lastRevision = revision;
  },
);

function onSearch(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
  void load(true);
}

function showClearConfirm(): void {
  confirmOpen.value = true;
  void nextTick(() => cancelClearRef.value?.focus());
}

function cancelClear(): void {
  confirmOpen.value = false;
  void nextTick(() => clearRef.value?.focus());
}

function acceptClear(): void {
  confirmOpen.value = false;
  void nextTick(() => clearRef.value?.focus());
  void changeHistory('clear');
}

function openRow(id: number): void {
  void changeHistory('open', id);
}
</script>

<template>
  <section id="history-panel" :hidden="!panelOpen">
    <div class="downloads-heading">
      <h1>历史记录</h1>
      <div class="bookmark-actions">
        <button id="history-clear" ref="clearRef" @click="showClearConfirm">清空历史</button>
        <button id="dismiss-history" class="icon" aria-label="关闭历史记录面板" @click="act('history')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </div>
    <div id="history-confirm" class="bookmark-row" :hidden="!confirmOpen">
      <div>清空所有浏览历史？</div>
      <button id="history-confirm-clear" @click="acceptClear">清空</button>
      <button id="history-cancel-clear" ref="cancelClearRef" @click="cancelClear">取消</button>
    </div>
    <label class="field bookmark-search">
      <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
      <input
        id="history-search"
        ref="searchRef"
        type="search"
        aria-label="搜索历史记录"
        placeholder="搜索标题或网址"
        autocomplete="off"
        :value="query"
        @input="onSearch"
      >
    </label>
    <p id="history-status" role="status" :hidden="!statusMessage">{{ statusMessage }}</p>
    <p id="history-empty" :hidden="emptyHidden">{{ emptyText }}</p>
    <div id="history-list">
      <article v-for="row in rows" :key="row.id" class="bookmark-row history-row">
        <div>
          <button type="button" class="bookmark-title" @click="openRow(row.id)">{{ row.title }}</button>
          <p>{{ row.url }}</p>
        </div>
        <time :datetime="new Date(row.visitedAt).toISOString()">{{ dateFormat.format(new Date(row.visitedAt)) }}</time>
        <button type="button" :aria-label="'删除历史记录：' + row.title" @click="changeHistory('remove', row.id)">删除</button>
      </article>
    </div>
    <button id="history-more" :hidden="!hasMore || loading" :disabled="loading" @click="load(false)">加载更多</button>
  </section>
</template>
