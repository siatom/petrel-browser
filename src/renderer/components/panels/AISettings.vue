<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { state } from '../../store/browser';
import {
  bridge,
  type AIModelSelection,
  type AIProtocol,
  type AIProvider,
  type AISettings,
} from '../../api/bridge';
import providerPresets from '../../../shared/ai-providers.json';
import ConfirmDialog from '../ConfirmDialog.vue';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string; resetToken?: number }>(), {
  idPrefix: 'ai-',
  resetToken: 0,
});

// 同一窗口可能同时挂载 petrel://ai 与设置页的 AI 分类，用前缀区分元素 ID 避免冲突。
const ids = computed(() => {
  const prefix = props.idPrefix;
  return {
    form: prefix + 'form',
    status: prefix + 'status',
    dialog: prefix + 'provider-dialog',
    title: prefix + 'provider-title',
    name: prefix + 'name',
    protocol: prefix + 'protocol',
    endpoint: prefix + 'endpoint',
    endpointHint: prefix + 'endpoint-hint',
    key: prefix + 'key',
    keyVisibility: prefix + 'key-visibility',
    model: prefix + 'model',
    modelAdd: prefix + 'model-add',
    test: prefix + 'test',
    save: prefix + 'save',
    cancel: prefix + 'cancel',
    speechProvider: prefix + 'speech-provider',
    speechModel: prefix + 'speech-model',
    speechStatus: prefix + 'speech-status',
  };
});

interface ProviderForm {
  id: string;
  preset: string;
  name: string;
  protocol: AIProtocol;
  endpoint: string;
  key: string;
  models: string[];
  enabled: boolean;
}

// 平铺卡片：主流预设各占一张卡片（未配置时展示为待配置状态），已保存的自定义/额外提供商各占一张卡片。
interface ProviderTile {
  key: string;
  preset: string;
  name: string;
  protocol: AIProtocol;
  endpoint: string;
  models: string[];
  provider: AIProvider | null;
  add?: boolean;
}

const protocolOptions = computed<{ value: AIProtocol; label: string }[]>(() => [
  { value: 'openai', label: t('aiPanel.protocol.openai') },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'ollama', label: 'Ollama' },
]);
const protocolLabels = computed(() => Object.fromEntries(protocolOptions.value.map(item => [item.value, item.label])) as Record<string, string>);

const providersList = ref<AIProvider[]>([]);
const translation = ref<AIModelSelection | null>(null);
// 燕灵语音输入的语音识别模型选择（独立于对话/翻译模型；仅 OpenAI 兼容接口支持转写）。
const speech = ref<AIModelSelection | null>(null);
const speechProviderId = ref('');
const speechModel = ref('');
const speechStatus = ref('');
const speechStatusKind = ref('');
const editor = ref<ProviderForm | null>(null);
const modelInput = ref('');
const nameRef = ref<HTMLInputElement>();
const formRef = ref<HTMLFormElement>();
const keyVisible = ref(false);
const busy = ref('');
const ready = ref(false);
const status = ref('');
const statusKind = ref('');
const pendingRemove = ref<AIProvider | null>(null);
const pendingReset = ref(false);
const providerDragType = 'application/x-petrel-ai-provider';
const presetDragType = 'application/x-petrel-ai-preset';
const draggingKey = ref('');
const presetOrder = ref<string[]>([]);

const resetDialog = computed(() => {
  if (!pendingReset.value) return null;
  return {
    title: t('aiPanel.resetTitle'),
    message: t('aiPanel.resetConfirm'),
    confirmLabel: t('settings.agentSecurity.reset.confirm'),
    cancelLabel: t('common.cancel'),
  };
});

const removeDialog = computed(() => {
  const provider = pendingRemove.value;
  if (!provider) return null;
  return {
    title: t('aiPanel.removeTitle'),
    message: t('aiPanel.confirmRemove'),
    subject: provider.name,
    meta: `${protocolLabel(provider.protocol)} · ${provider.endpoint}`,
    confirmLabel: t('common.confirmDelete'),
    cancelLabel: t('common.cancelDelete'),
  };
});
let originalEndpoint = '';
let revision = 0;
let previousFocus: HTMLElement | null = null;

const endpointHint = computed(() => editor.value?.protocol === 'gemini'
  ? t('aiPanel.endpointHint.gemini')
  : t('aiPanel.endpointHint.default'));

const editorTitle = computed(() => {
  const value = editor.value;
  if (!value) return '';
  if (value.id) return t('aiPanel.editor.editTitle');
  if (value.preset !== 'custom') return t('aiPanel.editor.configureTitle', { provider: value.name });
  return t('aiPanel.editor.addTitle');
});

const presetById = new Map(providerPresets.map(item => [item.id, item]));
const defaultPresetIds = providerPresets.filter(item => item.id !== 'custom').map(item => item.id);

// 全量预设顺序（不含自定义入口）：持久化的 presetOrder 在前，缺失/非法项按默认顺序补齐。
function orderedPresetIds(): string[] {
  const result: string[] = [];
  const push = (id: string) => {
    if (typeof id === 'string' && id !== 'custom' && presetById.has(id) && !result.includes(id)) result.push(id);
  };
  for (const id of presetOrder.value) push(id);
  for (const id of defaultPresetIds) push(id);
  return result;
}

// 已配置的提供商始终置顶（按持久化的 providers 顺序，可拖动排序）；未配置的主流预设按持久化预设顺序排在下方
// （同样支持拖动排序）；自定义接口入口固定在最后。
const tiles = computed<ProviderTile[]>(() => {
  const list = providersList.value;
  const result: ProviderTile[] = list.map(provider => ({
    key: 'provider:' + provider.id,
    preset: provider.preset || 'custom',
    name: provider.name,
    protocol: provider.protocol,
    endpoint: provider.endpoint,
    models: provider.models,
    provider,
  }));
  const configuredPresets = new Set(list.map(item => item.preset));
  for (const id of orderedPresetIds()) {
    if (configuredPresets.has(id)) continue;
    const preset = presetById.get(id);
    if (!preset) continue;
    result.push({
      key: 'preset:' + id,
      preset: id,
      name: presetName(preset),
      protocol: preset.protocol as AIProtocol,
      endpoint: preset.endpoint,
      models: preset.model ? [preset.model] : [],
      provider: null,
    });
  }
  result.push({
    key: 'preset:custom',
    preset: 'custom',
    name: t('ai.preset.custom'),
    protocol: 'openai',
    endpoint: '',
    models: [],
    provider: null,
    add: true,
  });
  return result;
});

function presetName(preset: { id: string; name: string }): string {
  const key = 'ai.preset.' + preset.id;
  const label = t(key);
  return label === key ? preset.name : label;
}

function tileInitial(tile: ProviderTile): string {
  return (tile.name.trim().charAt(0) || '?').toUpperCase();
}

function applySettings(settings: AISettings): void {
  providersList.value = Array.isArray(settings.providers) ? settings.providers : [];
  translation.value = settings.translation ?? null;
  speech.value = settings.speech ?? null;
  speechProviderId.value = speech.value?.providerId ?? '';
  speechModel.value = speech.value?.model ?? '';
  presetOrder.value = Array.isArray(settings.presetOrder) ? settings.presetOrder : [];
}

const speechProviders = computed(() => providersList.value.filter(provider => (
  provider.protocol === 'openai' && (provider.enabled || provider.id === speech.value?.providerId)
)));

const speechDirty = computed(() => {
  const providerId = speechProviderId.value;
  const model = speechModel.value.trim();
  const current = speech.value;
  if (!providerId && !model) return Boolean(current);
  if (!current) return true;
  return current.providerId !== providerId || current.model !== model;
});

const speechWarning = computed(() => {
  const current = speech.value;
  if (!current) return '';
  const provider = providersList.value.find(item => item.id === current.providerId);
  if (!provider) return t('aiPanel.speech.unavailableMissing');
  if (!provider.enabled) return t('aiPanel.speech.unavailableDisabled', { provider: provider.name });
  if (provider.protocol !== 'openai') return t('aiPanel.speech.unavailableProtocol', { provider: provider.name });
  return '';
});

function clearSpeechStatus(): void {
  speechStatus.value = '';
  speechStatusKind.value = '';
}

async function applySpeech(): Promise<void> {
  if (busy.value || !ready.value || !speechDirty.value) return;
  const providerId = speechProviderId.value;
  const model = speechModel.value.trim();
  if (!providerId && model) {
    speechStatus.value = t('aiPanel.speech.needProvider');
    speechStatusKind.value = 'error';
    return;
  }
  if (providerId && !model) {
    speechStatus.value = t('aiPanel.speech.needModel');
    speechStatusKind.value = 'error';
    return;
  }
  busy.value = 'speech';
  clearSpeechStatus();
  try {
    const result = await bridge.manageAI('set-speech', providerId ? { providerId, model } : null);
    if (result.error) {
      speechStatus.value = result.error;
      speechStatusKind.value = 'error';
      return;
    }
    if (result.settings) applySettings(result.settings);
    speechStatus.value = providerId ? t('aiPanel.speech.saved') : t('aiPanel.speech.cleared');
    speechStatusKind.value = 'success';
  } catch {
    speechStatus.value = t('common.actionFailed');
    speechStatusKind.value = 'error';
  } finally {
    if (busy.value === 'speech') busy.value = '';
  }
}

function protocolLabel(value: string): string {
  return protocolLabels.value[value] ?? value;
}

function clearStatus(): void {
  if (busy.value) return;
  status.value = '';
  statusKind.value = '';
}

function focusDialog(): void {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  void nextTick(() => nameRef.value?.focus());
}

function restoreFocus(): void {
  const target = previousFocus;
  previousFocus = null;
  if (target?.isConnected) target.focus();
}

function openPreset(presetId: string): void {
  if (busy.value || !ready.value) return;
  const preset = providerPresets.find(item => item.id === presetId) ?? providerPresets[providerPresets.length - 1];
  editor.value = {
    id: '',
    preset: preset.id,
    name: presetName(preset),
    protocol: preset.protocol as AIProtocol,
    endpoint: preset.endpoint,
    key: '',
    models: preset.model ? [preset.model] : [],
    enabled: true,
  };
  originalEndpoint = editor.value.endpoint;
  modelInput.value = '';
  keyVisible.value = false;
  clearStatus();
  focusDialog();
}

function openAdd(): void {
  openPreset('custom');
}

function openEdit(provider: AIProvider): void {
  if (busy.value || !ready.value) return;
  editor.value = {
    id: provider.id,
    preset: provider.preset ?? 'custom',
    name: provider.name,
    protocol: provider.protocol,
    endpoint: provider.endpoint,
    key: provider.key,
    models: [...provider.models],
    enabled: provider.enabled,
  };
  originalEndpoint = provider.endpoint;
  modelInput.value = '';
  keyVisible.value = false;
  clearStatus();
  focusDialog();
}

function cancelEdit(): void {
  if (busy.value) return;
  editor.value = null;
  modelInput.value = '';
  keyVisible.value = false;
  clearStatus();
  restoreFocus();
}

function configureTile(tile: ProviderTile): void {
  if (tile.provider) openEdit(tile.provider);
  else openPreset(tile.preset);
}

function toggleTile(tile: ProviderTile): void {
  if (tile.provider) void toggleProvider(tile.provider);
  else openPreset(tile.preset);
}

function removeTile(tile: ProviderTile): void {
  if (tile.provider) removeProvider(tile.provider);
}

// 拖动排序（参考搜索引擎设置页）：已配置提供商与未配置预设分别可在各自分组内重排；
// 已配置的始终置顶，因此不允许跨组放置，自定义入口（新增）固定在最后不可拖动。
function dragTypeOf(tile: ProviderTile): string {
  return tile.provider ? providerDragType : presetDragType;
}

function dragIdOf(tile: ProviderTile): string {
  return tile.provider ? tile.provider.id : tile.preset;
}

function onDragStart(event: DragEvent, tile: ProviderTile): void {
  if (tile.add || busy.value || !ready.value) {
    event.preventDefault();
    return;
  }
  draggingKey.value = tile.key;
  event.dataTransfer?.setData(dragTypeOf(tile), dragIdOf(tile));
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function onDragOver(event: DragEvent, tile: ProviderTile): void {
  if (tile.add || !event.dataTransfer?.types.includes(dragTypeOf(tile))) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const element = event.currentTarget as HTMLElement;
  if (draggingKey.value === tile.key) {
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

function onDrop(event: DragEvent, tile: ProviderTile): void {
  const element = event.currentTarget as HTMLElement;
  const position = element.dataset.drop;
  delete element.dataset.drop;
  if (!position || tile.add) return;
  const source = event.dataTransfer?.getData(dragTypeOf(tile)) || '';
  if (!source) return;
  event.preventDefault();
  if (tile.provider) void moveProvider(source, tile.provider.id, position as 'before' | 'after');
  else void movePreset(source, tile.preset, position as 'before' | 'after');
}

function clearDrop(): void {
  draggingKey.value = '';
  for (const element of document.querySelectorAll<HTMLElement>('.ai-provider-card[data-drop]')) delete element.dataset.drop;
}

async function moveProvider(sourceId: string, targetId: string, position: 'before' | 'after'): Promise<void> {
  if (busy.value || !ready.value || sourceId === targetId) return;
  const ids = providersList.value.map(item => item.id);
  const from = ids.indexOf(sourceId);
  if (from < 0) return;
  ids.splice(from, 1);
  const target = ids.indexOf(targetId);
  if (target < 0) return;
  ids.splice(position === 'before' ? target : target + 1, 0, sourceId);
  status.value = '';
  statusKind.value = '';
  busy.value = 'reorder';
  try {
    const result = await bridge.manageAI('reorder-providers', { ids });
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    if (result.settings) applySettings(result.settings);
  } catch {
    status.value = t('common.actionFailed');
    statusKind.value = 'error';
  } finally {
    if (busy.value === 'reorder') busy.value = '';
  }
}

async function movePreset(sourceId: string, targetId: string, position: 'before' | 'after'): Promise<void> {
  if (busy.value || !ready.value || sourceId === targetId) return;
  const visible = tiles.value.filter(item => !item.provider && !item.add).map(item => item.preset);
  const from = visible.indexOf(sourceId);
  if (from < 0) return;
  visible.splice(from, 1);
  const target = visible.indexOf(targetId);
  if (target < 0) return;
  visible.splice(position === 'before' ? target : target + 1, 0, sourceId);
  // 保持已配置预设在全量预设顺序中的位置不变，仅替换未配置预设槽位的顺序。
  const pending = new Set(visible);
  let cursor = 0;
  const ids = orderedPresetIds().map(id => pending.has(id) ? visible[cursor++] : id);
  status.value = '';
  statusKind.value = '';
  busy.value = 'reorder';
  try {
    const result = await bridge.manageAI('reorder-presets', { ids });
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    if (result.settings) applySettings(result.settings);
  } catch {
    status.value = t('common.actionFailed');
    statusKind.value = 'error';
  } finally {
    if (busy.value === 'reorder') busy.value = '';
  }
}

function editEndpoint(): void {
  const value = editor.value;
  if (!value || !value.key) return;
  if (value.endpoint === originalEndpoint) return;
  value.key = '';
  status.value = t('aiPanel.status.endpointChanged');
  statusKind.value = '';
}

function addModel(): void {
  const value = editor.value;
  if (!value) return;
  const model = modelInput.value.trim();
  if (!model) return;
  if (model.length > 256 || /[\r\n]/.test(model)) {
    status.value = t('ai.error.invalidModel');
    statusKind.value = 'error';
    return;
  }
  if (value.models.includes(model)) {
    modelInput.value = '';
    return;
  }
  if (value.models.length >= 100) {
    status.value = t('aiPanel.status.modelLimit');
    statusKind.value = 'error';
    return;
  }
  value.models.push(model);
  modelInput.value = '';
  clearStatus();
}

function removeModel(model: string): void {
  const value = editor.value;
  if (!value) return;
  value.models = value.models.filter(item => item !== model);
  clearStatus();
}

watch(() => [props.active, state.translationStatus] as const, async () => {
  const request = ++revision;
  editor.value = null;
  modelInput.value = '';
  keyVisible.value = false;
  status.value = '';
  statusKind.value = '';
  pendingReset.value = false;
  pendingRemove.value = null;
  ready.value = false;
  busy.value = '';
  providersList.value = [];
  translation.value = null;
  speech.value = null;
  speechProviderId.value = '';
  speechModel.value = '';
  clearSpeechStatus();
  previousFocus = null;
  draggingKey.value = '';
  if (!props.active) return;
  busy.value = 'read';
  try {
    const result = await bridge.manageAI('read');
    if (request !== revision) return;
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    if (result.settings) applySettings(result.settings);
    ready.value = true;
  } catch {
    if (request === revision) {
      status.value = t('aiPanel.status.readFailed');
      statusKind.value = 'error';
    }
  } finally {
    if (request === revision) busy.value = '';
  }
}, { immediate: true });

// 设置页右上角「恢复默认」按钮触发（仅在本页签激活时响应）：清空全部模型提供商与翻译模型选择。
function requestReset(): void {
  if (busy.value || !ready.value) return;
  status.value = '';
  statusKind.value = '';
  if (!providersList.value.length && !translation.value && !speech.value) {
    editor.value = null;
    status.value = t('aiPanel.status.reset');
    statusKind.value = 'success';
    return;
  }
  pendingReset.value = true;
}

async function confirmReset(): Promise<void> {
  if (busy.value || !ready.value) return;
  busy.value = 'reset';
  status.value = '';
  statusKind.value = '';
  try {
    const result = await bridge.manageAI('save', { providers: [], translation: null });
    pendingReset.value = false;
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    applySettings(result.settings ?? { providers: [], translation: null });
    editor.value = null;
    status.value = t('aiPanel.status.reset');
    statusKind.value = 'success';
  } catch {
    pendingReset.value = false;
    status.value = t('common.actionFailed');
    statusKind.value = 'error';
  } finally {
    busy.value = '';
  }
}

watch(() => props.resetToken, () => {
  if (props.active) requestReset();
});

async function perform(action: 'save' | 'test'): Promise<void> {
  const value = editor.value;
  if (!value || busy.value || !ready.value || !formRef.value?.reportValidity()) return;
  if (!value.models.length) {
    status.value = t('aiPanel.status.needModel');
    statusKind.value = 'error';
    return;
  }
  const request = revision;
  busy.value = action;
  status.value = action === 'test' ? t('aiPanel.status.testing') : t('aiPanel.status.saving');
  statusKind.value = 'pending';
  try {
    const payload = { ...value, models: [...value.models] };
    const result = action === 'test'
      ? await bridge.manageAI('test', payload)
      : await bridge.manageAI('save-provider', payload);
    if (request !== revision) return;
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    if (action === 'test') {
      status.value = t('aiPanel.status.testSuccess');
      statusKind.value = 'success';
      return;
    }
    if (result.settings) applySettings(result.settings);
    editor.value = null;
    status.value = t('aiPanel.status.saved');
    statusKind.value = 'success';
    restoreFocus();
  } catch {
    if (request === revision) {
      status.value = t('common.actionFailed');
      statusKind.value = 'error';
    }
  } finally {
    if (request === revision) busy.value = '';
  }
}

async function toggleProvider(provider: AIProvider): Promise<void> {
  if (busy.value || !ready.value) return;
  const nextEnabled = !provider.enabled;
  status.value = '';
  statusKind.value = '';
  busy.value = 'toggle';
  try {
    const result = await bridge.manageAI('toggle-provider', { id: provider.id, enabled: nextEnabled });
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    if (result.settings) applySettings(result.settings);
    status.value = nextEnabled ? t('aiPanel.status.enabled', { provider: provider.name }) : t('aiPanel.status.disabled', { provider: provider.name });
    statusKind.value = 'success';
  } catch {
    status.value = t('common.actionFailed');
    statusKind.value = 'error';
  } finally {
    if (busy.value === 'toggle') busy.value = '';
  }
}

function removeProvider(provider: AIProvider): void {
  if (busy.value || !ready.value) return;
  pendingRemove.value = provider;
}

async function confirmRemoveProvider(): Promise<void> {
  const provider = pendingRemove.value;
  if (!provider || busy.value || !ready.value) return;
  status.value = '';
  statusKind.value = '';
  busy.value = 'remove';
  try {
    const result = await bridge.manageAI('remove-provider', { id: provider.id });
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    if (result.settings) applySettings(result.settings);
    if (editor.value?.id === provider.id) {
      editor.value = null;
      restoreFocus();
    }
    status.value = t('aiPanel.status.removed', { provider: provider.name });
    statusKind.value = 'success';
  } catch {
    status.value = t('common.actionFailed');
    statusKind.value = 'error';
  } finally {
    if (busy.value === 'remove') busy.value = '';
    if (pendingRemove.value?.id === provider.id) pendingRemove.value = null;
  }
}
</script>

<template>
  <div class="ai-settings">
    <form :id="ids.form" ref="formRef" class="ai-form" @submit.prevent="perform('save')" @input.capture="clearStatus" @change.capture="clearStatus">
      <section class="translation-card ai-providers" :aria-label="t('aiPanel.providers')">
        <div class="ai-list-heading">
          <div>
            <h2>{{ t('aiPanel.providers') }}</h2>
            <p>{{ t('aiPanel.providersDescription') }}</p>
          </div>
        </div>
        <ul class="ai-provider-list">
          <li
            v-for="tile in tiles"
            :key="tile.key"
            class="ai-provider-card"
            :class="{ 'is-enabled': tile.provider?.enabled, 'is-off': Boolean(tile.provider) && !tile.provider?.enabled, 'is-unconfigured': !tile.provider, 'is-add': tile.add, 'is-dragging': !tile.add && draggingKey === tile.key }"
            :data-preset="tile.preset"
            :data-key="tile.key"
            :data-provider="tile.provider ? tile.provider.id : ''"
            @dragover="onDragOver($event, tile)"
            @dragleave="onDragLeave"
            @drop="onDrop($event, tile)"
          >
            <button
              v-if="!tile.add"
              type="button"
              class="ai-drag-handle"
              draggable="true"
              :aria-label="t('aiPanel.action.drag', { provider: tile.name })"
              :title="t('aiPanel.action.drag', { provider: tile.name })"
              @dragstart="onDragStart($event, tile)"
              @dragend="clearDrop"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>
            </button>
            <span v-else class="ai-drag-spacer" aria-hidden="true"></span>
            <span class="ai-provider-avatar" aria-hidden="true">
              <svg v-if="tile.add" class="lucide-icon" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
              <template v-else>{{ tileInitial(tile) }}</template>
            </span>
            <div class="ai-provider-main">
              <div class="ai-provider-title">
                <span class="ai-provider-name" :title="tile.name">{{ tile.name }}</span>
                <span class="ai-provider-tag">{{ tile.add ? t('aiPanel.protocol.openai') : protocolLabel(tile.protocol) }}</span>
                <span v-if="tile.add" class="ai-badge">{{ t('aiPanel.tile.addBadge') }}</span>
                <span v-else-if="tile.provider" class="ai-badge" :data-enabled="tile.provider.enabled">{{ tile.provider.enabled ? t('aiPanel.enabled') : t('aiPanel.disabled') }}</span>
                <span v-else class="ai-badge">{{ t('aiPanel.tile.unconfigured') }}</span>
              </div>
              <template v-if="tile.add">
                <p class="ai-provider-meta">{{ t('aiPanel.tile.customHint') }}</p>
              </template>
              <template v-else-if="tile.provider">
                <p class="ai-provider-meta" :title="tile.endpoint">{{ tile.endpoint }}</p>
                <p class="ai-provider-meta" :title="tile.models.join('\n')">{{ t('aiPanel.models', { models: tile.models.join(t('common.listSeparator')) }) }}</p>
              </template>
              <template v-else>
                <p class="ai-provider-meta">{{ t('aiPanel.tile.unconfiguredHint') }}</p>
              </template>
            </div>
            <div class="ai-provider-actions">
              <button
                v-if="tile.add"
                type="button"
                class="icon option add"
                :disabled="!ready || Boolean(busy)"
                :title="t('aiPanel.addProvider')"
                :aria-label="t('aiPanel.addProvider')"
                @click="openAdd"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
              </button>
              <template v-else>
                <button
                  type="button"
                  class="ai-switch"
                  role="switch"
                  :aria-checked="tile.provider?.enabled === true"
                  :disabled="!ready || Boolean(busy)"
                  :title="tile.provider?.enabled ? t('aiPanel.action.disable', { provider: tile.name }) : t('aiPanel.action.enable', { provider: tile.name })"
                  :aria-label="tile.provider?.enabled ? t('aiPanel.action.disable', { provider: tile.name }) : t('aiPanel.action.enable', { provider: tile.name })"
                  @click="toggleTile(tile)"
                ></button>
                <button
                  type="button"
                  class="icon option edit"
                  :disabled="!ready || Boolean(busy)"
                  :title="tile.provider ? t('aiPanel.action.edit', { provider: tile.name }) : t('aiPanel.action.configure', { provider: tile.name })"
                  :aria-label="tile.provider ? t('aiPanel.action.edit', { provider: tile.name }) : t('aiPanel.action.configure', { provider: tile.name })"
                  @click="configureTile(tile)"
                >
                  <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 3 5 5M4 20l4-1L21 6a2.8 2.8 0 0 0-4-4L4 15l-1 6Z"/></svg>
                </button>
                <button
                  v-if="tile.provider"
                  type="button"
                  class="icon option remove"
                  :disabled="!ready || Boolean(busy)"
                  :title="t('aiPanel.action.remove', { provider: tile.name })"
                  :aria-label="t('aiPanel.action.remove', { provider: tile.name })"
                  @click="removeTile(tile)"
                >
                  <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>
                </button>
              </template>
            </div>
          </li>
        </ul>
      </section>
      <p v-if="status && !editor" :id="ids.status" class="ai-status" role="status" :data-state="statusKind">{{ status }}</p>

      <section class="translation-card ai-speech" :aria-label="t('aiPanel.speech.title')">
        <div class="ai-list-heading">
          <div>
            <h2>{{ t('aiPanel.speech.title') }}</h2>
            <p>{{ t('aiPanel.speech.description') }}</p>
          </div>
        </div>
        <div class="ai-speech-fields">
          <label class="ai-speech-field">
            <span>{{ t('aiPanel.speech.provider') }}</span>
            <select
              :id="ids.speechProvider"
              v-model="speechProviderId"
              :disabled="!ready || Boolean(busy)"
              @change="clearSpeechStatus"
            >
              <option value="">{{ t('aiPanel.speech.providerNone') }}</option>
              <option v-for="provider in speechProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
            </select>
          </label>
          <label class="ai-speech-field">
            <span>{{ t('aiPanel.speech.model') }}</span>
            <input
              :id="ids.speechModel"
              v-model="speechModel"
              type="text"
              maxlength="256"
              autocomplete="off"
              spellcheck="false"
              :placeholder="t('aiPanel.speech.modelPlaceholder')"
              :disabled="!ready || Boolean(busy) || !speechProviderId"
              @input="clearSpeechStatus"
              @keydown.enter.prevent="applySpeech"
            >
          </label>
          <button
            type="button"
            class="settings-link ai-speech-save"
            :disabled="!ready || Boolean(busy) || !speechDirty"
            @click="applySpeech"
          >{{ t('aiPanel.speech.save') }}</button>
        </div>
        <p v-if="speechWarning && !speechStatus" class="ai-field-hint ai-speech-warning">{{ speechWarning }}</p>
        <p v-if="speechStatus" :id="ids.speechStatus" class="ai-status" role="status" :data-state="speechStatusKind">{{ speechStatus }}</p>
      </section>

      <div v-if="editor" class="ai-editor-overlay" @mousedown.self="cancelEdit" @keydown.esc.stop.prevent="cancelEdit">
        <fieldset :id="ids.dialog" class="translation-card ai-editor-dialog" role="dialog" aria-modal="true" :aria-labelledby="ids.title" :disabled="!ready || Boolean(busy)">
          <div class="ai-editor-head">
            <div>
              <h2 :id="ids.title">{{ editorTitle }}</h2>
              <p>{{ t('aiPanel.editor.description') }}</p>
            </div>
            <button type="button" class="icon" :title="t('aiPanel.editor.cancel')" :aria-label="t('aiPanel.editor.cancel')" @click="cancelEdit">
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
            </button>
          </div>
          <div class="translation-fields">
            <label>{{ t('aiPanel.editor.displayName') }}
              <input :id="ids.name" ref="nameRef" v-model="editor.name" name="name" type="text" required maxlength="128" autocomplete="off" spellcheck="false" :placeholder="t('aiPanel.editor.namePlaceholder')">
            </label>
            <label>{{ t('aiPanel.editor.protocol') }}
              <select :id="ids.protocol" v-model="editor.protocol" name="protocol">
                <option v-for="option in protocolOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
              </select>
            </label>
          </div>
          <label>{{ t('aiPanel.editor.endpoint') }}
            <input :id="ids.endpoint" v-model="editor.endpoint" name="endpoint" type="url" required maxlength="4096" spellcheck="false" :aria-describedby="ids.endpointHint" @input="editEndpoint">
          </label>
          <p :id="ids.endpointHint" class="ai-field-hint">{{ endpointHint }}</p>
          <div class="translation-key-field">
            <label :for="ids.key">API Key</label>
            <div class="translation-key-input">
              <input :id="ids.key" v-model="editor.key" name="key" :type="keyVisible ? 'text' : 'password'" maxlength="8192" autocomplete="off" spellcheck="false" :placeholder="t('aiPanel.editor.keyPlaceholder')">
              <button :id="ids.keyVisibility" class="ai-key-visibility" type="button" :aria-label="keyVisible ? t('aiPanel.editor.hideKey') : t('aiPanel.editor.showKey')" :aria-pressed="keyVisible" :aria-controls="ids.key" @click="keyVisible = !keyVisible">{{ keyVisible ? t('aiPanel.editor.hide') : t('aiPanel.editor.show') }}</button>
            </div>
          </div>
          <div class="ai-models-field">
            <label :for="ids.model">{{ t('aiPanel.editor.models') }}</label>
            <div class="ai-model-add">
              <input :id="ids.model" v-model="modelInput" name="model" type="text" maxlength="256" autocomplete="off" spellcheck="false" :placeholder="t('aiPanel.editor.modelPlaceholder')" @keydown.enter.prevent="addModel">
              <button :id="ids.modelAdd" type="button" class="icon" :title="t('aiPanel.editor.addModel')" :aria-label="t('aiPanel.editor.addModel')" @click="addModel">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
              </button>
            </div>
            <ul v-if="editor.models.length" class="ai-model-chips">
              <li v-for="model in editor.models" :key="model">
                <span>{{ model }}</span>
                <button type="button" class="icon" :title="t('aiPanel.editor.removeModel', { model })" :aria-label="t('aiPanel.editor.removeModel', { model })" @click="removeModel(model)">
                  <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
                </button>
              </li>
            </ul>
            <p v-else class="ai-field-hint">{{ t('aiPanel.editor.noModels') }}</p>
          </div>
          <p class="ai-field-hint">{{ t('aiPanel.editor.hint') }}</p>
          <p v-if="status" :id="ids.status" class="ai-status" role="status" :data-state="statusKind">{{ status }}</p>
          <div class="ai-editor-actions">
            <p>{{ t('aiPanel.editor.testNote') }}</p>
            <div class="translation-actions">
              <button :id="ids.test" type="button" class="icon" :disabled="!ready || Boolean(busy)" :title="t('aiPanel.editor.test')" :aria-label="t('aiPanel.editor.test')" @click="perform('test')">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8Z"/></svg>
              </button>
              <button :id="ids.save" type="submit" class="icon ai-save" :disabled="!ready || Boolean(busy)" :title="editor.id ? t('aiPanel.editor.save') : t('aiPanel.editor.addTitle')" :aria-label="editor.id ? t('aiPanel.editor.save') : t('aiPanel.editor.addTitle')">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
              </button>
              <button :id="ids.cancel" type="button" class="icon" :disabled="!ready || Boolean(busy)" :title="t('aiPanel.editor.cancel')" :aria-label="t('aiPanel.editor.cancel')" @click="cancelEdit">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
              </button>
            </div>
          </div>
        </fieldset>
      </div>
    </form>
    <ConfirmDialog
      v-if="resetDialog"
      :title="resetDialog.title"
      :message="resetDialog.message"
      :confirm-label="resetDialog.confirmLabel"
      :cancel-label="resetDialog.cancelLabel"
      :busy="busy === 'reset'"
      @confirm="confirmReset"
      @cancel="pendingReset = false"
    />
    <ConfirmDialog
      v-if="removeDialog"
      :title="removeDialog.title"
      :message="removeDialog.message"
      :subject="removeDialog.subject"
      :meta="removeDialog.meta"
      :confirm-label="removeDialog.confirmLabel"
      :cancel-label="removeDialog.cancelLabel"
      :busy="busy === 'remove'"
      @confirm="confirmRemoveProvider"
      @cancel="pendingRemove = null"
    />
  </div>
</template>

<style scoped>
.ai-form { display: grid; gap: 18px; }
.ai-list-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.ai-list-heading h2 { margin: 0; }
.ai-list-heading p { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-provider-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
.ai-provider-card { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 12px 14px 12px 10px; border: 1px solid var(--line); border-radius: 11px; background: var(--input); transition: border-color .15s ease, background .15s ease; }
.ai-provider-card.is-dragging { opacity: .55; }
.ai-provider-card[data-drop="before"] { box-shadow: inset 0 2px 0 var(--green); }
.ai-provider-card[data-drop="after"] { box-shadow: inset 0 -2px 0 var(--green); }
.ai-drag-handle, .ai-drag-spacer { flex: none; width: 20px; height: 28px; }
.ai-drag-handle { display: grid; place-items: center; padding: 0; border-radius: 6px; color: var(--muted); cursor: grab; }
.ai-drag-handle:hover { background: var(--hover); color: var(--text); }
.ai-drag-handle:active { cursor: grabbing; }
.ai-drag-handle .lucide-icon { width: 16px; height: 16px; fill: currentColor; stroke: none; }
.ai-provider-card.is-enabled { border-color: color-mix(in srgb, var(--green) 42%, var(--line)); }
.ai-provider-card.is-off .ai-provider-main { opacity: .62; }
.ai-provider-card.is-unconfigured, .ai-provider-card.is-add { border-style: dashed; background: transparent; }
.ai-provider-avatar { display: grid; place-items: center; flex: none; width: 34px; height: 34px; border-radius: 9px; background: var(--subtle); color: #fff; font-size: calc(14px * var(--ui-font-scale, 1)); font-weight: 700; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .1); }
.ai-provider-avatar .lucide-icon { width: 17px; height: 17px; stroke-width: 1.9; }
.ai-provider-card.is-add .ai-provider-avatar { background: var(--subtle); color: var(--muted); box-shadow: none; }
.ai-provider-card[data-preset="openai"] .ai-provider-avatar { background: #10a37f; }
.ai-provider-card[data-preset="deepseek"] .ai-provider-avatar { background: #4d6bfe; }
.ai-provider-card[data-preset="qwen"] .ai-provider-avatar { background: #615ced; }
.ai-provider-card[data-preset="moonshot"] .ai-provider-avatar { background: #1f2937; }
.ai-provider-card[data-preset="zhipu"] .ai-provider-avatar { background: #2563eb; }
.ai-provider-card[data-preset="siliconflow"] .ai-provider-avatar { background: #7c3aed; }
.ai-provider-card[data-preset="anthropic"] .ai-provider-avatar { background: #d97757; }
.ai-provider-card[data-preset="gemini"] .ai-provider-avatar { background: #4285f4; }
.ai-provider-card[data-preset="grok"] .ai-provider-avatar { background: #0f172a; }
.ai-provider-card[data-preset="ollama"] .ai-provider-avatar { background: #475569; }
.ai-provider-main { display: grid; gap: 3px; flex: 1; min-width: 0; }
.ai-provider-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.ai-provider-name { font-size: calc(14px * var(--ui-font-scale, 1)); font-weight: 600; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-provider-tag { color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.4; }
.ai-provider-meta { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.55; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-provider-actions { display: flex; align-items: center; flex: none; gap: 4px; }
.ai-badge { padding: 2px 7px; border-radius: 999px; font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; background: var(--subtle); color: var(--muted); }
.ai-badge[data-enabled="true"] { color: var(--green); }
.ai-switch { position: relative; flex: none; width: 36px; height: 20px; margin: 0 4px; padding: 0; border: 0; border-radius: 999px; background: var(--line); cursor: pointer; transition: background .15s ease; }
.ai-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--surface); box-shadow: 0 1px 2px #00000033; transition: transform .15s ease; }
.ai-switch[aria-checked="true"] { background: var(--green); }
.ai-switch[aria-checked="true"]::after { transform: translateX(16px); }
.ai-switch:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 2px; }
.ai-switch:disabled { cursor: default; opacity: .6; }
.icon { display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border-radius: 7px; color: var(--muted); transition: background .15s ease, color .15s ease; }
.icon .lucide-icon { width: 17px; height: 17px; stroke-width: 1.8; }
.icon:not(:disabled):hover { background: var(--hover); color: var(--text); }
.option.remove:not(:disabled):hover { background: var(--danger-bg); color: var(--danger); }
.option.add:not(:disabled):hover, .ai-save:not(:disabled):hover { color: var(--green); }
.ai-save { width: 34px; height: 34px; }
.ai-editor-overlay { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: 16px; background: light-dark(rgba(25, 33, 27, .32), rgba(0, 0, 0, .55)); animation: ai-editor-fade .14s ease-out; }
.ai-editor-dialog { display: grid; gap: 12px; width: min(100%, 560px); max-height: calc(100vh - 32px); overflow: auto; padding: 20px 22px; border-radius: 14px; box-shadow: 0 16px 40px light-dark(rgba(29, 40, 32, .18), rgba(0, 0, 0, .45)); animation: ai-editor-rise .16s ease-out; }
.ai-editor-dialog label { margin-top: 0; }
.ai-editor-dialog .translation-fields { gap: 14px; }
.ai-editor-dialog .ai-field-hint { margin-top: 0 !important; }
.ai-editor-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.ai-editor-head h2 { margin: 0; }
.ai-editor-head p { margin: 5px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; }
.ai-models-field { display: grid; gap: 8px; font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 500; }
.ai-model-add { display: flex; align-items: center; gap: 6px; }
.ai-model-add input { flex: 1; width: auto; min-width: 0; }
.ai-model-chips { display: flex; flex-wrap: wrap; gap: 7px; list-style: none; margin: 0; padding: 0; }
.ai-model-chips li { display: flex; align-items: center; gap: 4px; max-width: 100%; padding: 4px 4px 4px 10px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); font-size: calc(12px * var(--ui-font-scale, 1)); font-weight: 400; }
.ai-model-chips li span { overflow-wrap: anywhere; }
.ai-model-chips .icon { width: 22px; height: 22px; border-radius: 5px; }
.ai-model-chips .lucide-icon { width: 13px; height: 13px; }
.ai-editor-actions { display: flex; align-items: center; justify-content: space-between; gap: 18px; padding-top: 4px; }
.ai-editor-actions p { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-status { margin: 0; padding: 10px 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.7; overflow-wrap: anywhere; }
.ai-status[data-state="success"] { color: var(--green); }
.ai-status[data-state="error"] { color: var(--danger); }
.ai-settings :deep(.translation-key-input input) { padding-inline-end: 60px; }
.ai-key-visibility { position: absolute; inset-inline-end: 5px; top: 50%; transform: translateY(-50%); padding: 6px 8px; border-radius: 4px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.ai-key-visibility:hover { background: var(--surface); color: var(--green); }
.ai-speech-fields { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 10px; }
.ai-speech-field { display: grid; gap: 5px; flex: 1 1 180px; min-width: 0; font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--muted); }
.ai-speech-field select, .ai-speech-field input { width: 100%; min-width: 0; height: 34px; padding: 0 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); }
.ai-speech-field select:focus-visible, .ai-speech-field input:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.ai-speech-field select:disabled, .ai-speech-field input:disabled { opacity: .6; }
.ai-speech-save { flex: none; height: 34px; padding: 0 12px; border: 1px solid var(--line); border-radius: 7px; color: var(--green); font-size: calc(13px * var(--ui-font-scale, 1)); }
.ai-speech-save:not(:disabled):hover { background: var(--hover); }
.ai-speech-save:disabled { color: var(--muted); opacity: .6; }
.ai-speech-warning { margin: 10px 0 0; color: var(--danger); }
.ai-speech .ai-status { margin-top: 10px; }
@keyframes ai-editor-fade { from { opacity: 0; } }
@keyframes ai-editor-rise { from { opacity: 0; transform: translateY(6px) scale(.98); } }
@media (max-width: 640px) {
  .ai-provider-card { padding: 10px 12px 10px 8px; gap: 8px; }
  .ai-editor-dialog .translation-fields { grid-template-columns: 1fr; gap: 12px; }
  .translation-actions, .ai-editor-actions .translation-actions { justify-content: flex-end; }
  .ai-editor-actions { flex-direction: column; align-items: stretch; gap: 10px; }
}
@media (prefers-reduced-motion: reduce) {
  .icon, .ai-switch, .ai-switch::after { transition: none; }
  .ai-editor-overlay, .ai-editor-dialog { animation: none; }
}
</style>
