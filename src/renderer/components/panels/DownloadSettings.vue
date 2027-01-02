<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { bridge } from '../../api/bridge';
import type { DownloadEngineState, DownloadEnginesState, DownloadSettingsState } from '../../api/bridge';
import { state } from '../../store/browser';
import { t } from '../../i18n';

type EngineAction = 'read' | 'refresh' | 'reset' | 'check' | 'save-path' | 'set-enabled' | 'reorder';

const props = withDefaults(defineProps<{ active: boolean; resetToken?: number }>(), { resetToken: 0 });
const settings = ref<DownloadSettingsState | null>(null);
const message = ref('');
const busy = ref(false);
const choosing = ref(false);
const engines = ref<DownloadEnginesState | null>(null);
// 输入框草稿：只在 read / reset / 成功 save-path 后由主进程回填，避免覆盖用户正在编辑的其它行。
const enginePaths = reactive<Record<string, string>>({});
const engineBusy = reactive<Record<string, boolean>>({});
const installing = reactive<Record<string, boolean>>({});
const engineMessage = ref('');
const enginesLoading = ref(false);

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

function syncEnginePaths(list: DownloadEnginesState): void {
  for (const id of list.order) {
    const engine = list.engines[id];
    if (engine) enginePaths[id] = engine.custom;
  }
}

// 统一走主进程回包覆盖本地状态：set-enabled / reorder 不做乐观更新，避免两处状态不一致。
async function refreshEngines(action: EngineAction, value?: unknown, id?: string): Promise<void> {
  if (id) engineBusy[id] = true;
  const bulk = action === 'read' || action === 'reset' || action === 'refresh';
  if (bulk) enginesLoading.value = true;
  try {
    const result = await bridge.manageDownloadEngines(action, value);
    if (result.state) {
      engines.value = result.state;
      if (action === 'read' || action === 'reset') syncEnginePaths(result.state);
      else if (action === 'save-path' && id && result.state.engines[id]) enginePaths[id] = result.state.engines[id].custom;
    }
    engineMessage.value = result.error ?? (bulk ? result.state?.message ?? '' : '');
  } catch {
    engineMessage.value = t(bulk ? 'downloadEngines.readFailed' : 'downloadEngines.saveFailed');
  } finally {
    if (id) engineBusy[id] = false;
    if (bulk) enginesLoading.value = false;
  }
}

function engineList(): DownloadEngineState[] {
  if (!engines.value) return [];
  return engines.value.order
    .map(id => engines.value?.engines[id])
    .filter((engine): engine is DownloadEngineState => !!engine);
}

// 一行状态文案：安装中 → 检测中 → 停用提示 → 未检测 → 可用（版本 + 路径）→ 不可用（原因 + 命令）
function engineStatus(item: DownloadEngineState): string {
  if (installing[item.id]) return t('downloadEngines.installing', { engine: item.label });
  if (engineBusy[item.id]) return t('downloadEngines.statusChecking');
  if (!item.enabled) {
    if (!item.checked) return t('downloadEngines.statusDisabled');
    if (!item.available) return item.error || t('downloadEngines.statusUnavailable');
    return item.label + (item.version ? ' ' + item.version : '');
  }
  if (!item.checked) return t('downloadEngines.statusIdle');
  const name = item.version ? item.label + ' ' + item.version : t('downloadEngines.statusAvailable');
  if (item.available) return name + ' · ' + (item.resolved || item.command);
  return (item.error || t('downloadEngines.statusUnavailable')) + ' · ' + item.command;
}

function checkEngine(id: string): void {
  void refreshEngines('check', { id, path: enginePaths[id] ?? '' }, id);
}

// 未安装时由主进程下载官方包、校验并安装，成功后自动回填路径与状态。
async function installEngine(id: string): Promise<void> {
  if (engineBusy[id]) return;
  const label = engines.value?.engines[id]?.label || id;
  engineBusy[id] = true;
  installing[id] = true;
  engineMessage.value = '';
  try {
    const result = await bridge.manageDownloadEngines('install', { id });
    if (result.state) {
      engines.value = result.state;
      if (result.state.engines[id]) enginePaths[id] = result.state.engines[id].custom;
    }
    engineMessage.value = result.error ?? '';
  } catch {
    engineMessage.value = t('downloadEngines.install.error.failed', { engine: label });
  } finally {
    engineBusy[id] = false;
    installing[id] = false;
  }
}

function saveEnginePath(id: string): void {
  void refreshEngines('save-path', { id, path: enginePaths[id] ?? '' }, id);
}

function resetEnginePath(id: string): void {
  enginePaths[id] = '';
  void refreshEngines('save-path', { id, path: '' }, id);
}

function onToggle(id: string, event: Event): void {
  const enabled = (event.target as HTMLInputElement).checked;
  void refreshEngines('set-enabled', { id, enabled }, id);
}

// 排序参考搜索引擎列表：拖动手柄在外部引擎之间重排（内置 Chromium 固定末位，不参与拖放）。
const engineDragType = 'application/x-petrel-download-engine';
let draggingEngine = '';

function onDragStart(event: DragEvent, id: string): void {
  draggingEngine = id;
  event.dataTransfer?.setData(engineDragType, id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function onDragOver(event: DragEvent, id: string): void {
  if (!event.dataTransfer?.types.includes(engineDragType)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const element = event.currentTarget as HTMLElement;
  if (draggingEngine === id) {
    delete element.dataset.drop;
    return;
  }
  const rect = element.getBoundingClientRect();
  element.dataset.drop = event.clientY - rect.top < rect.height / 2 ? 'before' : 'after';
}

function onDragLeave(event: DragEvent): void {
  const element = event.currentTarget as HTMLElement;
  if (!element.contains(event.relatedTarget as Node | null)) delete element.dataset.drop;
}

function onDrop(event: DragEvent, target: string): void {
  const element = event.currentTarget as HTMLElement;
  const source = event.dataTransfer?.getData(engineDragType) || draggingEngine;
  const position = element.dataset.drop;
  delete element.dataset.drop;
  draggingEngine = '';
  if (!source || !position || source === target) return;
  event.preventDefault();
  moveEngineTo(source, target, position as 'before' | 'after');
}

function clearEngineDrop(): void {
  draggingEngine = '';
  for (const element of document.querySelectorAll<HTMLElement>('.download-engine-row[data-drop]')) delete element.dataset.drop;
}

// 落点即目标引擎的前/后；结果与当前顺序一致时不发请求（避免无谓重排与状态回滚闪烁）。
function moveEngineTo(source: string, target: string, position: 'before' | 'after'): void {
  const current = engines.value?.order;
  if (!current || source === target || !current.includes(source)) return;
  const order = current.filter(id => id !== source);
  const targetIndex = order.indexOf(target);
  if (targetIndex < 0) return;
  order.splice(targetIndex + (position === 'after' ? 1 : 0), 0, source);
  if (order.every((id, index) => id === current[index])) return;
  void refreshEngines('reorder', { order });
}

// 页面右上角「恢复默认」按钮触发：恢复默认下载目录与「下载前询问保存位置」，并重置引擎顺序/开关/路径。
async function resetDefaults(): Promise<void> {
  if (busy.value || enginesLoading.value) return;
  message.value = '';
  engineMessage.value = '';
  await saveSettings({ directory: '', ask: true });
  await refreshEngines('reset');
}

watch(() => props.resetToken, () => {
  if (props.active) void resetDefaults();
});

watch([() => state.panel === 'settings', () => props.active], ([open, active]) => {
  if (!open || !active) return;
  message.value = '';
  engineMessage.value = '';
  void loadSettings();
  void refreshEngines('read');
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
      <h2>{{ t('downloadEngines.sectionTitle') }}</h2>
      <p>{{ t('downloadEngines.sectionDescription') }}</p>
      <p class="download-setting-hint">{{ t('downloadEngines.priorityHint') }}</p>
      <p v-if="engineMessage" class="settings-meta adblock-message" role="alert">{{ engineMessage }}</p>

      <p v-if="enginesLoading" class="download-setting-hint">{{ t('downloadEngines.loading') }}</p>
      <template v-else>
        <ol class="download-engine-list">
          <li
            v-for="item in engineList()"
            :key="item.id"
            class="download-engine-row"
            :class="{ 'is-unavailable': item.checked && !item.available, 'is-disabled': !item.enabled }"
            @dragover="onDragOver($event, item.id)"
            @dragleave="onDragLeave"
            @drop="onDrop($event, item.id)"
          >
            <div class="download-engine-head">
              <button
                type="button"
                class="download-engine-handle"
                draggable="true"
                :aria-label="t('downloadEngines.dragLabel', { engine: item.label })"
                :title="t('downloadEngines.dragLabel', { engine: item.label })"
                @dragstart="onDragStart($event, item.id)"
                @dragend="clearEngineDrop"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>
              </button>
              <label class="settings-switch download-engine-toggle">
                <input
                  type="checkbox"
                  :checked="item.enabled"
                  :disabled="!!engineBusy[item.id]"
                  :aria-label="t('downloadEngines.enableLabel', { engine: item.label })"
                  @change="onToggle(item.id, $event)"
                >
                <span class="download-engine-name">{{ item.label }}</span>
              </label>
            </div>

            <div class="download-controls" :class="{ 'is-unavailable': item.checked && !item.available }">
              <span
                class="download-engine-dot"
                :class="{ 'is-ok': item.available, 'is-busy': !!engineBusy[item.id] }"
                aria-hidden="true"
              ></span>
              <span class="download-engine-detail">{{ engineStatus(item) }}</span>
              <button
                type="button"
                class="icon"
                :title="t('downloadEngines.checkLabel', { engine: item.label })"
                :aria-label="t('downloadEngines.checkLabel', { engine: item.label })"
                :disabled="!!engineBusy[item.id]"
                @click="checkEngine(item.id)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                  <path d="M3 3v5h5"/>
                  <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/>
                  <path d="M16 16h5v5"/>
                </svg>
              </button>
              <button
                v-if="item.checked && !item.available && item.installable"
                type="button"
                class="icon"
                :title="t('downloadEngines.installLabel', { engine: item.label })"
                :aria-label="t('downloadEngines.installLabel', { engine: item.label })"
                :disabled="!!engineBusy[item.id]"
                @click="installEngine(item.id)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                  <path d="m7 10 5 5 5-5"/>
                  <path d="M12 15V3"/>
                </svg>
              </button>
            </div>

            <form class="download-controls download-engine-form" @submit.prevent="saveEnginePath(item.id)">
              <input
                v-model="enginePaths[item.id]"
                type="text"
                :aria-label="t('downloadEngines.savePathLabel', { engine: item.label })"
                :placeholder="t('downloadEngines.pathPlaceholder', { engine: item.label })"
                autocomplete="off"
                spellcheck="false"
              >
              <button
                type="submit"
                class="icon"
                :title="t('downloadEngines.savePath')"
                :aria-label="t('downloadEngines.savePathLabel', { engine: item.label })"
                :disabled="!!engineBusy[item.id]"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
              </button>
              <button
                type="button"
                class="icon"
                :title="t('downloadEngines.resetPath')"
                :aria-label="t('downloadEngines.resetPathLabel', { engine: item.label })"
                :disabled="!!engineBusy[item.id] || !item.custom"
                @click="resetEnginePath(item.id)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                  <path d="M3 3v5h5"/>
                </svg>
              </button>
            </form>

            <p v-if="item.fromEnv" class="download-setting-hint">{{ t('downloadEngines.envHint', { engine: item.label, env: item.envVar }) }}</p>
          </li>
        </ol>

        <div class="download-engine-row download-engine-locked" aria-disabled="true">
          <span class="download-engine-name">{{ t('downloadEngines.nativeLabel') }}</span>
          <p class="download-setting-hint">{{ t('downloadEngines.nativeHint') }}</p>
        </div>
      </template>
    </div>
  </div>
</template>
