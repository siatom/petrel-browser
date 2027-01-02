<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { act, downloads, openSettings, state } from '../../store/browser';
import { bridge } from '../../api/bridge';
import type { DownloadEngineState, DownloadEnginesState, DownloadRow } from '../../api/bridge';
import DownloadFileIcon from './DownloadFileIcon.vue';
import { language, t } from '../../i18n';
import PageWidthToggle from '../PageWidthToggle.vue';

const locale = computed(() => (language.value === 'zh-CN' ? 'zh-CN' : 'en-US'));
const statusLabels = computed<Record<string, string>>(() => ({
  active: t('downloads.status.active'),
  paused: t('downloads.status.paused'),
  completed: t('downloads.status.completed'),
  cancelled: t('downloads.status.cancelled'),
  interrupted: t('downloads.status.interrupted'),
}));
const numberFormat = computed(() => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 1 }));
const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'long', day: 'numeric' }));
const panelOpen = computed(() => state.panel === 'downloads');
const query = ref('');
const copiedId = ref('');
const toast = ref('');
const engines = ref<DownloadEnginesState | null>(null);
const enginesBusy = ref(false);
const enginesFailed = ref(false);
let toastTimer: number | undefined;
let copiedTimer: number | undefined;

interface DownloadGroup {
  key: string;
  label: string;
  rows: DownloadRow[];
}

// 按日分组标签与日期格式化器都是稳定的，缓存后避免每次进度刷新为每行重建 Intl.DateTimeFormat。
const dayLabelCache = new Map<string, string>();
watch(language, () => dayLabelCache.clear());

function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return date.getFullYear() + '-' + date.getMonth() + '-' + date.getDate();
}

function dayLabel(timestamp: number): string {
  const key = dayKey(timestamp);
  const cacheKey = locale.value + '|' + key;
  const cached = dayLabelCache.get(cacheKey);
  if (cached) return cached;
  const date = new Date(timestamp);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(date);
  target.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - target.getTime()) / 86400000);
  let label: string;
  if (days === 0) label = t('downloads.today');
  else if (days === 1) label = t('downloads.yesterday');
  else label = dateFormat.value.format(date);
  dayLabelCache.set(cacheKey, label);
  return label;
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
const emptyText = computed(() => hasRows.value ? t('downloads.emptyNoMatch') : t('downloads.empty'));
const hasClearable = computed(() => downloads.rows.some(row => row.state !== 'active' && row.state !== 'paused'));

// 顶部引擎摘要：可用且启用的引擎按优先级拼接（如 aria2c 1.37.0 › curl 8.23.0）；一个都没有则显示内置下载。
const activeEngines = computed<DownloadEngineState[]>(() => {
  if (!engines.value) return [];
  return engines.value.order
    .map(id => engines.value?.engines[id])
    .filter((engine): engine is DownloadEngineState => !!engine && engine.enabled && engine.available);
});
const hasEngine = computed(() => activeEngines.value.length > 0);
const engineSummary = computed(() => {
  if (enginesFailed.value) return t('downloadEngines.readFailed');
  if (!activeEngines.value.length) return t('downloadEngines.nativeLabel');
  return activeEngines.value.map(engine => (engine.version ? engine.label + ' ' + engine.version : engine.label)).join(' › ');
});

function size(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  let value = bytes;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return numberFormat.value.format(value) + ' ' + units[unit];
}

function metadata(row: DownloadRow): string {
  const labels: (string | undefined)[] = [statusLabels.value[row.state] ?? t('downloads.status.failed')];
  if (row.state === 'active') labels.push(t('downloads.connections', { count: row.connections ?? 0 }));
  else if (row.total) labels.push(size(row.total));
  if (row.error && row.state !== 'active') labels.push(row.error);
  return labels.filter(Boolean).join(' · ');
}

function stateLabel(row: DownloadRow): string {
  if (row.state === 'active' || row.state === 'completed') return '';
  return statusLabels.value[row.state] ?? t('downloads.status.failed');
}

function percent(row: DownloadRow): number | null {
  if (!row.total) return null;
  return Math.min(100, Math.floor((row.received ?? 0) * 100 / row.total));
}

function amount(row: DownloadRow): string {
  const value = percent(row);
  if (value === null) return t('downloads.downloaded', { size: size(row.received ?? 0) });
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
  notify(t('downloads.copiedLink'));
}

function removeRow(row: DownloadRow): void {
  act('download-remove', row.id);
}

function pauseRow(row: DownloadRow): void {
  act('download-pause', row.id);
}

function resumeRow(row: DownloadRow): void {
  act('download-resume', row.id);
}

function retryRow(row: DownloadRow): void {
  act('download-retry', row.id);
}

function clearAll(): void {
  act('downloads-clear');
}

function onSearch(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
}

async function refreshEngines(action: 'read' | 'refresh'): Promise<void> {
  enginesBusy.value = true;
  try {
    const result = await bridge.manageDownloadEngines(action);
    if (result.error) {
      enginesFailed.value = true;
      engines.value = null;
      return;
    }
    enginesFailed.value = false;
    if (result.state) engines.value = result.state;
  } catch {
    // IPC 失败（窗口销毁等）不允许冒泡成未捕获拒绝：清空摘要并给出提示文案。
    enginesFailed.value = true;
    engines.value = null;
  } finally {
    enginesBusy.value = false;
  }
}

function openDownloadSettings(): void {
  openSettings('downloads');
}

watch(panelOpen, open => {
  if (!open) {
    copiedId.value = '';
    return;
  }
  act('downloads-sync');
  void refreshEngines('read');
}, { immediate: true });

onBeforeUnmount(() => {
  clearTimeout(toastTimer);
  clearTimeout(copiedTimer);
});
</script>

<template>
  <section id="download-panel" :hidden="!panelOpen">
    <div class="page-shell">
      <div class="downloads-heading">
        <h1>{{ t('downloads.title') }}</h1>
        <div class="download-actions-bar">
          <button
            id="downloads-clear"
            class="icon"
            :title="t('downloads.clearHint')"
            :aria-label="t('downloads.clear')"
            :disabled="!hasClearable"
            @click="clearAll"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
          </button>
          <button id="downloads-settings" class="icon" :title="t('downloads.settings')" :aria-label="t('downloads.openSettings')" @click="openDownloadSettings">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/></svg>
          </button>
          <PageWidthToggle />
          <button id="dismiss" class="icon" :title="t('downloads.close')" :aria-label="t('downloads.close')" @click="act('downloads')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>

      <label class="field download-search">
        <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        <input
          id="download-search"
          type="search"
          :aria-label="t('downloads.search')"
          :placeholder="t('downloads.search')"
          autocomplete="off"
          spellcheck="false"
          :value="query"
          @input="onSearch"
        >
      </label>

      <div id="download-engine" class="download-controls" :class="{ 'is-unavailable': enginesFailed || (!!engines && !hasEngine) }">
        <span class="download-engine-dot" :class="{ 'is-ok': hasEngine, 'is-busy': enginesBusy }" aria-hidden="true"></span>
        <span class="download-engine-label">{{ t('downloadEngines.sectionTitle') }}</span>
        <span class="download-engine-detail">
          <template v-if="enginesBusy">{{ t('downloadEngines.statusChecking') }}</template>
          <template v-else>{{ engineSummary }}</template>
        </span>
        <button
          type="button"
          class="icon"
          :title="t('downloadEngines.refreshLabel')"
          :aria-label="t('downloadEngines.refreshLabel')"
          :disabled="enginesBusy"
          @click="refreshEngines('refresh')"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>
        </button>
      </div>

      <p id="download-empty" :hidden="hasMatches">{{ emptyText }}</p>
      <div id="download-list" :hidden="!hasMatches">
        <section v-for="group in groups" :key="group.key" class="download-group">
          <h2 class="download-group-title">{{ group.label }}</h2>
          <div class="download-group-list">
            <article
              v-for="row in group.rows"
              :key="row.id"
              class="download-row"
              :class="{
                'is-active': row.state === 'active',
                'is-paused': row.state === 'paused',
                'is-completed': row.state === 'completed' && !row.missing,
                'is-missing': row.state === 'completed' && row.missing,
                'is-cancelled': row.state === 'cancelled',
                'is-interrupted': row.state === 'interrupted' || (row.state !== 'active' && row.state !== 'paused' && row.state !== 'completed' && row.state !== 'cancelled' && row.state !== 'interrupted'),
              }"
            >
              <DownloadFileIcon :name="row.name" />

              <div class="download-main">
                <div class="download-title-line">
                  <button
                    v-if="row.state === 'completed' && !row.missing"
                    type="button"
                    class="download-name-button"
                    :title="t('downloads.openFile', { name: row.name })"
                    @click="openRow(row)"
                  >
                    <strong class="download-name">{{ row.name }}</strong>
                  </button>
                  <strong v-else class="download-name">{{ row.name }}</strong>
                  <span v-if="stateLabel(row)" class="download-state-label">{{ stateLabel(row) }}</span>
                  <span v-if="row.engine" class="download-engine-tag" :data-engine="row.engine">{{ row.engine }}</span>
                </div>

                <template v-if="row.state === 'active' || row.state === 'paused'">
                  <p v-if="row.state === 'active'" class="download-meta">{{ metadata(row) }}</p>
                  <div class="download-metrics">
                    <span>{{ amount(row) }}</span>
                    <span v-if="row.state === 'active'" class="download-speed">{{ size(row.speed ?? 0) }}/s</span>
                  </div>
                  <progress v-if="percent(row) !== null" max="100" :value="percent(row) ?? undefined" :aria-label="t('downloads.progress', { name: row.name })"></progress>
                  <progress v-else max="100" :aria-label="t('downloads.progress', { name: row.name })"></progress>
                </template>
                <p v-else class="download-meta">{{ metadata(row) }}</p>
              </div>

              <div class="download-actions">
                <button
                  v-if="row.url"
                  type="button"
                  class="icon"
                  :class="{ 'is-copied': copiedId === row.id }"
                  :title="copiedId === row.id ? t('downloads.copiedLink') : t('downloads.copyLink')"
                  :aria-label="t('downloads.copyLinkLabel', { name: row.name })"
                  @click="copyLink(row)"
                >
                  <svg v-if="copiedId === row.id" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
                  <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                </button>
                <button
                  v-if="row.state === 'completed' && !row.missing"
                  type="button"
                  class="icon"
                  :title="t('downloads.reveal')"
                  :aria-label="t('downloads.revealLabel', { name: row.name })"
                  @click="revealRow(row)"
                >
                  <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
                </button>
                <button
                  v-if="row.state === 'active'"
                  type="button"
                  class="icon"
                  :title="t('downloads.pause')"
                  :aria-label="t('downloads.pauseLabel', { name: row.name })"
                  @click="pauseRow(row)"
                >
                  <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg>
                </button>
                <button
                  v-else-if="row.state === 'paused'"
                  type="button"
                  class="icon"
                  :title="t('downloads.resume')"
                  :aria-label="t('downloads.resumeLabel', { name: row.name })"
                  @click="resumeRow(row)"
                >
                  <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3l14 9-14 9z"/></svg>
                </button>
                <button
                  v-if="row.state === 'interrupted' && row.url"
                  type="button"
                  class="icon"
                  :title="t('downloads.retry')"
                  :aria-label="t('downloads.retryLabel', { name: row.name })"
                  @click="retryRow(row)"
                >
                  <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
                </button>
                <button
                  type="button"
                  class="icon download-remove"
                  :title="row.state === 'active' || row.state === 'paused' ? t('downloads.cancel') : t('downloads.remove')"
                  :aria-label="(row.state === 'active' || row.state === 'paused' ? t('downloads.cancelLabel') : t('downloads.removeLabel')) + row.name"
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
