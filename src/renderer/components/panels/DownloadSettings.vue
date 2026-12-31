<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { bridge } from '../../api/bridge';
import type { Aria2State, DownloadSettingsState } from '../../api/bridge';
import { state } from '../../store/browser';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; resetToken?: number }>(), { resetToken: 0 });
const settings = ref<DownloadSettingsState | null>(null);
const message = ref('');
const busy = ref(false);
const choosing = ref(false);
const aria2 = ref<Aria2State | null>(null);
const aria2Path = ref('');
const aria2Message = ref('');
const aria2Busy = ref(false);

const directoryText = computed(() => {
  if (!settings.value) return t('downloadSettings.loading');
  return settings.value.directory || settings.value.systemDirectory;
});
const directoryHint = computed(() => {
  if (!settings.value) return '';
  if (settings.value.ask) return t('downloadSettings.askHint');
  return t('downloadSettings.directHint');
});

async function loadSettings(): Promise<void> {
  try {
    const result = await bridge.manageDownloadSettings('read');
    if (result.settings) {
      settings.value = result.settings;
      if (result.settings.message) message.value = result.settings.message;
    }
  } catch {
    message.value = t('downloadSettings.readFailed');
  }
}

async function saveSettings(value: { directory?: string; ask?: boolean }): Promise<void> {
  busy.value = true;
  message.value = '';
  try {
    const result = await bridge.manageDownloadSettings('save', value);
    if (result.settings) settings.value = result.settings;
    message.value = result.error ?? '';
  } catch {
    message.value = t('downloadSettings.saveFailed');
  } finally {
    busy.value = false;
  }
}

async function chooseDirectory(): Promise<void> {
  choosing.value = true;
  message.value = '';
  try {
    const result = await bridge.manageDownloadSettings('choose-directory');
    if (result.settings) settings.value = result.settings;
    if (!result.canceled) message.value = result.error ?? '';
  } catch {
    message.value = t('downloadSettings.chooseFailed');
  } finally {
    choosing.value = false;
  }
}

function resetDirectory(): void {
  void saveSettings({ directory: '' });
}

function toggleAsk(event: Event): void {
  const ask = (event.target as HTMLInputElement).checked;
  if (settings.value) settings.value = { ...settings.value, ask };
  void saveSettings({ ask });
}

async function refreshAria2(action: 'read' | 'check' | 'save', value?: string): Promise<void> {
  aria2Busy.value = true;
  try {
    const result = await bridge.manageAria2(action, value);
    if (result.state) {
      aria2.value = result.state;
      if (action === 'read' || (action === 'save' && !result.error)) aria2Path.value = result.state.custom;
    }
    aria2Message.value = result.error ?? '';
  } catch {
    aria2Message.value = t('downloadSettings.aria2ReadFailed');
  } finally {
    aria2Busy.value = false;
  }
}

function checkAria2(): void {
  void refreshAria2('check', aria2Path.value);
}

function saveAria2(): void {
  void refreshAria2('save', aria2Path.value);
}

function resetAria2(): void {
  aria2Path.value = '';
  void refreshAria2('save', '');
}

// 页面右上角「恢复默认」按钮触发：恢复默认下载目录与“下载前询问保存位置”，并清除自定义 aria2c 路径。
async function resetDefaults(): Promise<void> {
  if (busy.value || aria2Busy.value) return;
  aria2Path.value = '';
  message.value = '';
  aria2Message.value = '';
  await saveSettings({ directory: '', ask: true });
  await refreshAria2('save', '');
}

watch(() => props.resetToken, () => {
  if (props.active) void resetDefaults();
});

watch([() => state.panel === 'settings', () => props.active], ([open, active]) => {
  if (!open || !active) return;
  message.value = '';
  aria2Message.value = '';
  void loadSettings();
  void refreshAria2('read');
}, { immediate: true });
</script>

<template>
  <div id="settings-section-downloads" class="settings-section" role="tabpanel" :aria-label="t('downloadSettings.sectionLabel')">
    <div class="settings-card">
      <h2>{{ t('downloadSettings.locationSection') }}</h2>
      <p>{{ t('downloadSettings.locationDescription') }}</p>
      <div class="download-setting-row">
        <div class="download-setting-info">
          <span class="download-setting-label">{{ t('downloadSettings.defaultDirectory') }}</span>
          <span class="download-setting-path" :title="settings?.effectiveDirectory || ''">{{ directoryText }}</span>
          <span v-if="directoryHint" class="download-setting-hint">{{ directoryHint }}</span>
        </div>
        <div class="download-setting-actions">
          <button
            type="button"
            class="icon"
            :title="t('downloadSettings.changeDirectory')"
            :aria-label="t('downloadSettings.changeDirectory')"
            :disabled="!settings || busy || choosing"
            @click="chooseDirectory"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>
            </svg>
          </button>
          <button
            type="button"
            class="icon"
            :title="t('downloadSettings.resetDirectory')"
            :aria-label="t('downloadSettings.resetDirectory')"
            :disabled="!settings?.directory || busy || choosing"
            @click="resetDirectory"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
              <path d="M3 3v5h5"/>
            </svg>
          </button>
        </div>
      </div>
      <label class="settings-switch">
        <input
          type="checkbox"
          :checked="settings?.ask ?? true"
          :disabled="!settings || busy"
          @change="toggleAsk"
        >
        <span class="settings-switch-text">
          <strong>{{ t('downloadSettings.askLabel') }}</strong>
          <span>{{ t('downloadSettings.askDescription') }}</span>
        </span>
      </label>
      <p v-if="message" class="settings-meta adblock-message" role="alert">{{ message }}</p>
    </div>
    <div class="settings-card">
      <h2>{{ t('downloadSettings.engineSection') }}</h2>
      <p>{{ t('downloadSettings.engineDescription') }}</p>
      <div class="download-controls" :class="{ 'is-unavailable': aria2 && !aria2.available }">
        <span class="download-engine-dot" :class="{ 'is-ok': aria2?.available, 'is-busy': aria2Busy }" aria-hidden="true"></span>
        <span class="download-engine-label">aria2c</span>
        <span class="download-engine-detail">
          <template v-if="!aria2">{{ t('downloadSettings.engineChecking') }}</template>
          <template v-else-if="aria2.available">{{ aria2.version ? 'aria2c ' + aria2.version : t('downloadSettings.engineAvailable') }} · {{ aria2.resolved || aria2.command }}</template>
          <template v-else>{{ aria2.error || t('downloadSettings.engineUnavailable') }} · {{ aria2.command }}</template>
        </span>
        <button
          type="button"
          class="icon"
          :title="t('downloadSettings.checkEngine')"
          :aria-label="t('downloadSettings.checkEngineLabel')"
          :disabled="aria2Busy"
          @click="checkAria2"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
            <path d="M3 3v5h5"/>
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/>
            <path d="M16 16h5v5"/>
          </svg>
        </button>
      </div>
      <form class="download-controls download-engine-form" @submit.prevent="saveAria2">
        <input
          v-model="aria2Path"
          type="text"
          :aria-label="t('downloadSettings.enginePathLabel')"
          :placeholder="t('downloadSettings.enginePathPlaceholder')"
          autocomplete="off"
          spellcheck="false"
        >
        <button type="submit" class="icon" :title="t('downloadSettings.savePath')" :aria-label="t('downloadSettings.savePathLabel')" :disabled="aria2Busy">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
        </button>
        <button
          type="button"
          class="icon"
          :title="t('downloadSettings.resetDefault')"
          :aria-label="t('downloadSettings.resetDefaultLabel')"
          :disabled="aria2Busy || !aria2?.custom"
          @click="resetAria2"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
            <path d="M3 3v5h5"/>
          </svg>
        </button>
      </form>
      <p v-if="aria2 && aria2.fromEnv" class="download-setting-hint">{{ t('downloadSettings.envHint') }}</p>
      <p v-if="aria2Message" class="settings-meta adblock-message" role="alert">{{ aria2Message }}</p>
    </div>
  </div>
</template>
