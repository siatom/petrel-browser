<script setup lang="ts">
import { computed, watch } from 'vue';
import { act, state } from '../../store/browser';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; resetToken?: number }>(), { resetToken: 0 });
const perf = computed(() => state.performance);
// 与主进程 performance-settings.js 中的可选等待时间保持一致。
const sleepDelays = [5, 15, 30, 60];

watch([() => state.panel === 'settings', () => props.active], ([open, active]) => {
  if (!open || !active) return;
  act('performance-refresh');
}, { immediate: true });
// 页面右上角「恢复默认」按钮触发（仅在本分类激活时响应）。
watch(() => props.resetToken, () => {
  if (props.active) resetPerformance();
});

function resetPerformance(): void {
  act('performance-set', { hardwareAcceleration: true, backgroundThrottling: true, tabSleep: true, tabSleepMinutes: 15 });
}

function formatMemory(megabytes: number): string {
  if (!Number.isFinite(megabytes) || megabytes <= 0) return '0 MB';
  if (megabytes >= 1024) return (megabytes / 1024).toFixed(2) + ' GB';
  return Math.round(megabytes) + ' MB';
}

function formatCpu(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return '0%';
  return (Math.round(percent * 10) / 10) + '%';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, index);
  const digits = index === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits) + ' ' + units[index];
}

function toggleTabSleep(event: Event): void {
  act('performance-set', { tabSleep: (event.target as HTMLInputElement).checked });
}

function selectSleepMinutes(minutes: number): void {
  act('performance-set', { tabSleepMinutes: minutes });
}

function toggleBackgroundThrottling(event: Event): void {
  act('performance-set', { backgroundThrottling: (event.target as HTMLInputElement).checked });
}

function toggleHardwareAcceleration(event: Event): void {
  act('performance-set', { hardwareAcceleration: (event.target as HTMLInputElement).checked });
}

function clearCache(): void {
  act('performance-clear-cache');
}

function relaunch(): void {
  act('performance-relaunch');
}
</script>

<template>
  <div id="settings-section-performance" class="settings-section" role="tabpanel" :aria-label="t('settings.category.performance')">
    <div class="settings-card">
      <h2>{{ t('performance.overview.section') }}</h2>
      <p>{{ t('performance.overview.description') }}</p>
      <div class="perf-stats" role="group" :aria-label="t('performance.overview.section')">
        <div class="perf-stat">
          <span class="perf-stat-label">{{ t('performance.overview.memory') }}</span>
          <strong class="perf-stat-value">{{ formatMemory(perf.memoryMB) }}</strong>
        </div>
        <div class="perf-stat">
          <span class="perf-stat-label">{{ t('performance.overview.cpu') }}</span>
          <strong class="perf-stat-value">{{ formatCpu(perf.cpuPercent) }}</strong>
        </div>
        <div class="perf-stat">
          <span class="perf-stat-label">{{ t('performance.overview.processes') }}</span>
          <strong class="perf-stat-value">{{ perf.processCount }}</strong>
        </div>
        <div class="perf-stat">
          <span class="perf-stat-label">{{ t('performance.overview.sleeping') }}</span>
          <strong class="perf-stat-value">{{ perf.sleepingTabs }}</strong>
        </div>
        <div class="perf-stat">
          <span class="perf-stat-label">{{ t('performance.overview.saved') }}</span>
          <strong class="perf-stat-value">{{ formatMemory(perf.sleepingSavedMB) }}</strong>
        </div>
      </div>
      <p v-if="perf.message" class="settings-meta adblock-message" role="alert">{{ perf.message }}</p>
    </div>
    <div class="settings-card">
      <h2>{{ t('performance.tabSleep.section') }}</h2>
      <p>{{ t('performance.tabSleep.description') }}</p>
      <label class="settings-switch">
        <input type="checkbox" :checked="perf.tabSleep" @change="toggleTabSleep">
        <span class="settings-switch-text">
          <strong>{{ t('performance.tabSleep.enable') }}</strong>
          <span>{{ t('performance.tabSleep.enableHint') }}</span>
        </span>
      </label>
      <div class="perf-delay" :class="{ 'is-disabled': !perf.tabSleep }">
        <span class="font-row-label">{{ t('performance.tabSleep.delay') }}</span>
        <div class="settings-options" role="radiogroup" :aria-label="t('performance.tabSleep.delay')">
          <label v-for="minutes in sleepDelays" :key="minutes" class="settings-option">
            <input
              type="radio"
              name="tab-sleep-minutes"
              :value="minutes"
              :checked="perf.tabSleepMinutes === minutes"
              :disabled="!perf.tabSleep"
              @change="selectSleepMinutes(minutes)"
            >
            {{ t('performance.tabSleep.minutes', { count: minutes }) }}
          </label>
        </div>
      </div>
    </div>
    <div class="settings-card">
      <h2>{{ t('performance.background.section') }}</h2>
      <p>{{ t('performance.background.description') }}</p>
      <label class="settings-switch">
        <input type="checkbox" :checked="perf.backgroundThrottling" @change="toggleBackgroundThrottling">
        <span class="settings-switch-text">
          <strong>{{ t('performance.background.throttle') }}</strong>
          <span>{{ t('performance.background.throttleHint') }}</span>
        </span>
      </label>
    </div>
    <div class="settings-card">
      <h2>{{ t('performance.hardware.section') }}</h2>
      <p>{{ t('performance.hardware.description') }}</p>
      <label class="settings-switch">
        <input type="checkbox" :checked="perf.hardwareAcceleration" @change="toggleHardwareAcceleration">
        <span class="settings-switch-text">
          <strong>{{ t('performance.hardware.enable') }}</strong>
          <span>{{ t('performance.hardware.enableHint') }}</span>
        </span>
      </label>
      <div v-if="perf.hardwareAcceleration !== perf.hardwareAccelerationActive" class="perf-restart" role="status">
        <span>{{ t('performance.hardware.restartRequired') }}</span>
        <button
          type="button"
          class="icon perf-restart-button"
          :title="t('performance.hardware.restartNow')"
          :aria-label="t('performance.hardware.restartNow')"
          @click="relaunch"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 2v10"/>
            <path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>
          </svg>
        </button>
      </div>
    </div>
    <div class="settings-card">
      <h2>{{ t('performance.cache.section') }}</h2>
      <p>{{ t('performance.cache.description') }}</p>
      <div class="download-setting-row perf-cache-row">
        <div class="download-setting-info">
          <span class="download-setting-label">{{ t('performance.cache.size') }}</span>
          <span class="download-setting-path">{{ formatBytes(perf.cacheSize) }}</span>
          <span class="download-setting-hint">{{ t('performance.cache.hint') }}</span>
        </div>
        <div class="download-setting-actions">
          <button
            type="button"
            class="icon"
            :title="t('performance.cache.clear')"
            :aria-label="t('performance.cache.clear')"
            :disabled="perf.cacheClearing || perf.cacheSize <= 0"
            @click="clearCache"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6h18"/>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>
              <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
              <path d="M10 11v6"/>
              <path d="M14 11v6"/>
            </svg>
          </button>
        </div>
      </div>
      <p v-if="perf.cacheMessage" class="settings-meta" role="status">{{ perf.cacheMessage }}</p>
    </div>
  </div>
</template>
