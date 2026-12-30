<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { act, downloads, state } from '../../store/browser';
import type { DownloadRow } from '../../api/bridge';
import DownloadFileIcon from './DownloadFileIcon.vue';
import petrelIcon from '../../../../assets/branding/petrel-icon.png';

const statusLabels: Record<string, string> = {
  active: '下载中', completed: '已完成', cancelled: '已取消', interrupted: '下载中断',
};
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const panelOpen = computed(() => state.panel === 'downloads');
const query = ref('');
const copiedId = ref('');
const toast = ref('');
let toastTimer: number | undefined;
let copiedTimer: number | undefined;

interface DownloadGroup {
  key: string;
  label: string;
  rows: DownloadRow[];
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
  if (days === 0) return '今天';
  if (days === 1) return '昨天';
  return date.getFullYear() + '年' + (date.getMonth() + 1) + '月' + date.getDate() + '日';
}

const groups = computed<DownloadGroup[]>(() => {
  const keyword = query.value.trim().toLocaleLowerCase();
  const entries = downloads.rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => !keyword || (row.name + ' ' + (row.url ?? '') + ' ' + row.engine).toLocaleLowerCase().includes(keyword))
    .sort((a, b) => (b.row.startedAt ?? 0) - (a.row.startedAt ?? 0) || b.index - a.index);
  const result: DownloadGroup[] = [];
  for (const { row } of entries) {
    const timestamp = row.startedAt ?? Date.now();
    const key = dayKey(timestamp);
    let group = result.at(-1);
    if (!group || group.key !== key) {
      group = { key, label: dayLabel(timestamp), rows: [] };
      result.push(group);
    }
    group.rows.push(row);
  }
  return result;
});

const hasRows = computed(() => downloads.rows.length > 0);
const hasMatches = computed(() => groups.value.length > 0);
const emptyText = computed(() => hasRows.value ? '没有匹配的下载记录' : '暂无下载记录');
const hasClearable = computed(() => downloads.rows.some(row => row.state !== 'active'));

function size(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  let value = bytes;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return numberFormat.format(value) + ' ' + units[unit];
}

function metadata(row: DownloadRow): string {
  const labels: (string | undefined)[] = [statusLabels[row.state] ?? '下载失败', row.engine];
  if (row.state === 'active') labels.push((row.connections ?? 0) + ' 个连接');
  else if (row.total) labels.push(size(row.total));
  return labels.filter(Boolean).join(' · ');
}

function stateLabel(row: DownloadRow): string {
  if (row.state === 'active') return '';
  if (row.state === 'completed') return row.missing ? '已删除' : '';
  return statusLabels[row.state] ?? '下载失败';
}

function percent(row: DownloadRow): number | null {
  if (!row.total) return null;
  return Math.min(100, Math.floor((row.received ?? 0) * 100 / row.total));
}

function amount(row: DownloadRow): string {
  const value = percent(row);
  if (value === null) return '已下载 ' + size(row.received ?? 0);
  return value + '% · ' + size(row.received ?? 0) + ' / ' + size(row.total ?? 0);
}

function notify(message: string): void {
  toast.value = message;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.value = ''; }, 1800);
}

function openRow(row: DownloadRow): void {
  if (row.state !== 'completed' || row.missing) return;
  act('download-open', row.id);
}

function revealRow(row: DownloadRow): void {
  act('reveal', row.id);
}

function copyLink(row: DownloadRow): void {
  if (!row.url) return;
  act('download-copy-link', row.id);
  copiedId.value = row.id;
  clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => { copiedId.value = ''; }, 1600);
  notify('已复制下载链接');
}

function removeRow(row: DownloadRow): void {
  act('download-remove', row.id);
}

function clearAll(): void {
  act('downloads-clear');
}

function onSearch(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
}

watch(panelOpen, open => {
  if (!open) {
    copiedId.value = '';
    return;
  }
  act('downloads-sync');
}, { immediate: true });

onBeforeUnmount(() => {
  clearTimeout(toastTimer);
  clearTimeout(copiedTimer);
});
</script>

<template>
  <section id="download-panel" :hidden="!panelOpen">
    <div class="downloads-shell">
    <header class="downloads-topbar">
      <div class="downloads-title">
        <img :src="petrelIcon" width="30" height="30" alt="" draggable="false">
        <h1>下载内容</h1>
      </div>
      <label class="field downloads-search">
        <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        <input
          id="download-search"
          type="search"
          aria-label="搜索下载记录"
          placeholder="搜索下载记录"
          autocomplete="off"
          spellcheck="false"
          :value="query"
          @input="onSearch"
        >
      </label>
      <div class="downloads-toolbar">
        <button id="downloads-clear" type="button" title="清除已结束的下载记录，不删除已下载的文件" :disabled="!hasClearable" @click="clearAll">全部清除</button>
        <button id="dismiss" class="icon download-close" type="button" aria-label="关闭下载面板" title="关闭" @click="act('downloads')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </header>

    <div id="empty" class="download-empty" :hidden="hasMatches">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
      <p>{{ emptyText }}</p>
    </div>

    <div id="download-list" class="download-groups" :hidden="!hasMatches">
      <section v-for="group in groups" :key="group.key" class="download-group">
        <h2 class="download-group-title">{{ group.label }}</h2>
        <div class="download-group-list">
          <article
            v-for="row in group.rows"
            :key="row.id"
            class="download-row"
            :class="{
              'is-active': row.state === 'active',
              'is-completed': row.state === 'completed' && !row.missing,
              'is-missing': row.state === 'completed' && row.missing,
              'is-cancelled': row.state === 'cancelled',
              'is-interrupted': row.state === 'interrupted' || (row.state !== 'active' && row.state !== 'completed' && row.state !== 'cancelled' && row.state !== 'interrupted'),
            }"
          >
            <DownloadFileIcon :name="row.name" />

            <div class="download-main">
              <div class="download-title-line">
                <button
                  v-if="row.state === 'completed' && !row.missing"
                  type="button"
                  class="download-name-button"
                  :title="'打开文件：' + row.name"
                  @click="openRow(row)"
                >
                  <strong class="download-name">{{ row.name }}</strong>
                </button>
                <strong v-else class="download-name">{{ row.name }}</strong>
                <span v-if="stateLabel(row)" class="download-state-label">{{ stateLabel(row) }}</span>
                <span v-if="row.state !== 'active'" class="sr-only">{{ metadata(row) }}</span>
              </div>

              <template v-if="row.state === 'active'">
                <p class="download-meta">{{ metadata(row) }}</p>
                <div class="download-metrics">
                  <span>{{ amount(row) }}</span>
                  <span class="download-speed">{{ size(row.speed ?? 0) }}/s</span>
                </div>
                <progress v-if="percent(row) !== null" max="100" :value="percent(row) ?? undefined" :aria-label="row.name + '下载进度'"></progress>
                <progress v-else max="100" :aria-label="row.name + '下载进度'"></progress>
              </template>
            </div>

            <div class="download-actions">
              <button
                v-if="row.url"
                type="button"
                class="download-action"
                :class="{ 'is-copied': copiedId === row.id }"
                :title="copiedId === row.id ? '已复制下载链接' : '复制下载链接'"
                :aria-label="'复制下载链接：' + row.name"
                @click="copyLink(row)"
              >
                <svg v-if="copiedId === row.id" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
                <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
              </button>
              <button
                v-if="row.state === 'completed' && !row.missing"
                type="button"
                class="download-action"
                :title="'打开所在文件夹'"
                :aria-label="'打开所在文件夹：' + row.name"
                @click="revealRow(row)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
              </button>
              <button
                type="button"
                class="download-action download-remove"
                :class="{ 'is-cancel': row.state === 'active' }"
                :title="row.state === 'active' ? '取消下载' : '移除记录'"
                :aria-label="(row.state === 'active' ? '取消下载：' : '移除记录：') + row.name"
                :data-download="row.id"
                @click="removeRow(row)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
              </button>
            </div>
          </article>
        </div>
      </section>
    </div>

    <p id="download-toast" role="status" :hidden="!toast">{{ toast }}</p>
    </div>
  </section>
</template>
