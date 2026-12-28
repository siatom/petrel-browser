<script setup lang="ts">
import { computed } from 'vue';
import { act, downloads, state } from '../../store/browser';
import type { DownloadRow } from '../../api/bridge';

const statusLabels: Record<string, string> = {
  active: '下载中', completed: '已完成', cancelled: '已取消', interrupted: '下载中断',
};
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const rows = computed(() => downloads.rows.slice().reverse());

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

function percent(row: DownloadRow): number | null {
  if (!row.total) return null;
  return Math.min(100, Math.floor((row.received ?? 0) * 100 / row.total));
}

function amount(row: DownloadRow): string {
  const value = percent(row);
  if (value === null) return '已下载 ' + size(row.received ?? 0);
  return value + '% · ' + size(row.received ?? 0) + ' / ' + size(row.total ?? 0);
}
</script>

<template>
  <section id="download-panel" :hidden="state.panel !== 'downloads'">
    <div class="downloads-heading">
      <h1>下载</h1>
      <button id="dismiss" class="icon" aria-label="关闭下载面板" @click="act('downloads')">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <p id="empty" :hidden="downloads.rows.length > 0">暂无下载</p>
    <div id="download-list">
      <article v-for="row in rows" :key="row.id" class="download-row">
        <div>
          <strong>{{ row.name }}</strong>
          <p>{{ metadata(row) }}</p>
          <template v-if="row.state === 'active'">
            <div class="download-metrics">
              <span>{{ amount(row) }}</span>
              <span class="download-speed">{{ size(row.speed ?? 0) }}/s</span>
            </div>
            <progress v-if="percent(row) !== null" max="100" :value="percent(row) ?? undefined" :aria-label="row.name + '下载进度'"></progress>
            <progress v-else max="100" :aria-label="row.name + '下载进度'"></progress>
          </template>
        </div>
        <button v-if="row.state === 'active'" type="button" :data-download="row.id" @click="act('cancel', row.id)">取消</button>
        <button v-else-if="row.state === 'completed'" type="button" :data-download="row.id" @click="act('reveal', row.id)">打开文件夹</button>
      </article>
    </div>
  </section>
</template>
