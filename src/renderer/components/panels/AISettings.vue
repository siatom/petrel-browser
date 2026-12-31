<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import {
  bridge,
  type AIModelSelection,
  type AIProtocol,
  type AIProvider,
  type AISettings,
  type AgentState,
} from '../../api/bridge';
import providerPresets from '../../../shared/ai-providers.json';
import ConfirmDialog from '../ConfirmDialog.vue';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string }>(), { idPrefix: 'ai-' });

// 同一窗口可能同时挂载 petrel://ai 与设置页的 AI 分类，用前缀区分元素 ID 避免冲突。
const ids = computed(() => {
  const prefix = props.idPrefix;
  return {
    form: prefix + 'form',
    status: prefix + 'status',
    translationNotice: prefix + 'translation-notice',
    add: prefix + 'add',
    provider: prefix + 'provider',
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
    agentModel: prefix + 'agent-model',
    agentPositionLabel: prefix + 'agent-position-label',
    agentMaxSteps: prefix + 'agent-max-steps',
    agentMaxStepsHint: prefix + 'agent-max-steps-hint',
    agentContextWindow: prefix + 'agent-context-window',
    agentContextWindowHint: prefix + 'agent-context-window-hint',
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

const protocolOptions = computed<{ value: AIProtocol; label: string }[]>(() => [
  { value: 'openai', label: t('aiPanel.protocol.openai') },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'ollama', label: 'Ollama' },
]);
const protocolLabels = computed(() => Object.fromEntries(protocolOptions.value.map(item => [item.value, item.label])) as Record<string, string>);

const providersList = ref<AIProvider[]>([]);
const translation = ref<AIModelSelection | null>(null);
const editor = ref<ProviderForm | null>(null);
const modelInput = ref('');
const nameRef = ref<HTMLInputElement>();
const formRef = ref<HTMLFormElement>();
const keyVisible = ref(false);
const busy = ref('');
const ready = ref(false);
const status = ref('');
const statusKind = ref('');
const stepsError = ref('');
const stepsBusy = ref(false);
const contextError = ref('');
const contextBusy = ref(false);
const pendingRemove = ref<AIProvider | null>(null);
const agent = ref<AgentState | null>(null);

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
let unsubscribeAgent: (() => void) | undefined;

const endpointHint = computed(() => editor.value?.protocol === 'gemini'
  ? t('aiPanel.endpointHint.gemini')
  : t('aiPanel.endpointHint.default'));

const agentModelValue = computed(() => agent.value?.selection
  ? `${agent.value.selection.providerId}::${agent.value.selection.model}`
  : '');

const agentModelGroups = computed(() => {
  const groups: { providerId: string; providerName: string; models: string[] }[] = [];
  for (const item of agent.value?.models ?? []) {
    let group = groups.find(entry => entry.providerId === item.providerId);
    if (!group) {
      group = { providerId: item.providerId, providerName: item.providerName, models: [] };
      groups.push(group);
    }
    group.models.push(item.model);
  }
  return groups;
});

const agentPosition = computed<'left' | 'right'>(() => state.agent?.position === 'left' ? 'left' : 'right');

const translationNotice = computed(() => {
  const selection = translation.value;
  if (!selection) return '';
  const provider = providersList.value.find(item => item.id === selection.providerId);
  if (!provider) return t('aiPanel.notice.providerRemoved');
  if (!provider.enabled) return t('aiPanel.notice.providerDisabled', { provider: provider.name });
  if (!provider.models.includes(selection.model)) {
    return t('aiPanel.notice.modelMissing', { model: selection.model, provider: provider.name });
  }
  return '';
});

async function loadAgent(): Promise<void> {
  try {
    const result = await bridge.manageAgent('state');
    if (result.state) agent.value = result.state;
  } catch {
    // 读取海燕状态失败时保持当前展示。
  }
}

async function changeAgentModel(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value;
  const index = value.indexOf('::');
  if (index < 0) return;
  try {
    const result = await bridge.manageAgent('select-model', {
      providerId: value.slice(0, index),
      model: value.slice(index + 2),
    });
    if (result.state) agent.value = result.state;
  } catch {
    // 切换失败时保持原选择。
  }
}

async function changeMaxSteps(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const restore = () => { input.value = String(agent.value?.maxSteps ?? 50); };
  const value = Number(input.value);
  if (stepsBusy.value) return;
  stepsError.value = '';
  if (!Number.isInteger(value)) {
    stepsError.value = t('agent.error.invalidMaxSteps', { min: 1, max: 100 });
    restore();
    return;
  }
  stepsBusy.value = true;
  try {
    const result = await bridge.manageAgent('set-max-steps', value);
    if (result.error) {
      stepsError.value = result.error;
      restore();
      return;
    }
    if (result.state) agent.value = result.state;
  } catch {
    stepsError.value = t('common.actionFailed');
    restore();
  } finally {
    stepsBusy.value = false;
  }
}

async function changeContextWindow(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const restore = () => { input.value = agent.value?.contextWindow ? String(agent.value.contextWindow) : ''; };
  if (contextBusy.value) return;
  contextError.value = '';
  const raw = input.value.trim();
  const value = raw === '' ? 0 : Number(raw);
  if (!Number.isInteger(value) || (value !== 0 && (value < 1024 || value > 10000000))) {
    contextError.value = t('agent.error.invalidContextWindow', { min: 1024, max: 10000000 });
    restore();
    return;
  }
  contextBusy.value = true;
  try {
    const result = await bridge.manageAgent('set-context-window', value);
    if (result.error) {
      contextError.value = result.error;
      restore();
      return;
    }
    if (result.state) agent.value = result.state;
  } catch {
    contextError.value = t('common.actionFailed');
    restore();
  } finally {
    contextBusy.value = false;
  }
}

function setAgentPosition(position: 'left' | 'right'): void {
  if (agentPosition.value !== position) act('agent-position', position);
}

function presetName(preset: { id: string; name: string }): string {
  const key = 'ai.preset.' + preset.id;
  const label = t(key);
  return label === key ? preset.name : label;
}

function applySettings(settings: AISettings): void {
  providersList.value = Array.isArray(settings.providers) ? settings.providers : [];
  translation.value = settings.translation ?? null;
}

function protocolLabel(value: string): string {
  return protocolLabels.value[value] ?? value;
}

function clearStatus(): void {
  if (busy.value) return;
  status.value = '';
  statusKind.value = '';
}

function openAdd(): void {
  if (busy.value || !ready.value) return;
  const preset = providerPresets[0];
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
  void nextTick(() => nameRef.value?.focus());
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
  void nextTick(() => nameRef.value?.focus());
}

function cancelEdit(): void {
  if (busy.value) return;
  editor.value = null;
  modelInput.value = '';
  keyVisible.value = false;
  clearStatus();
}

function choosePreset(): void {
  const value = editor.value;
  if (!value) return;
  const preset = providerPresets.find(item => item.id === value.preset) ?? providerPresets[providerPresets.length - 1];
  value.name = presetName(preset);
  value.protocol = preset.protocol as AIProtocol;
  value.endpoint = preset.endpoint;
  value.models = preset.model ? [preset.model] : [];
  value.key = '';
  originalEndpoint = preset.endpoint;
  modelInput.value = '';
  keyVisible.value = false;
  clearStatus();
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
  stepsError.value = '';
  stepsBusy.value = false;
  ready.value = false;
  busy.value = '';
  providersList.value = [];
  translation.value = null;
  if (!props.active) return;
  void loadAgent();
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
    if (editor.value?.id === provider.id) editor.value = null;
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

onMounted(() => {
  unsubscribeAgent = bridge.onAgentState(next => {
    agent.value = next;
  });
});

onBeforeUnmount(() => {
  unsubscribeAgent?.();
});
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
          <button :id="ids.add" type="button" class="icon ai-add" :disabled="!ready || Boolean(busy)" :title="t('aiPanel.addProvider')" :aria-label="t('aiPanel.addProvider')" @click="openAdd">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
          </button>
        </div>
        <p v-if="!providersList.length" class="ai-empty">{{ t('aiPanel.empty') }}</p>
        <ul v-else class="ai-provider-list">
          <li v-for="provider in providersList" :key="provider.id" class="ai-provider-row" :class="{ 'is-disabled': !provider.enabled }">
            <div class="ai-provider-main">
              <div class="ai-provider-title">
                <span class="ai-provider-name">{{ provider.name }}</span>
                <span class="ai-badge" :data-enabled="provider.enabled">{{ provider.enabled ? t('aiPanel.enabled') : t('aiPanel.disabled') }}</span>
                <span v-if="translation?.providerId === provider.id" class="ai-badge is-used">{{ t('aiPanel.usedByTranslation') }}</span>
              </div>
              <p class="ai-provider-meta" :title="provider.endpoint">{{ protocolLabel(provider.protocol) }} · {{ provider.endpoint }}</p>
              <p class="ai-provider-models" :title="provider.models.join('\n')">{{ t('aiPanel.models', { models: provider.models.join(t('common.listSeparator')) }) }}</p>
            </div>
            <div class="ai-provider-actions">
              <button
                type="button"
                class="icon option"
                :disabled="Boolean(busy)"
                :title="t('aiPanel.action.edit', { provider: provider.name })"
                :aria-label="t('aiPanel.action.edit', { provider: provider.name })"
                @click="openEdit(provider)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 3 5 5M4 20l4-1L21 6a2.8 2.8 0 0 0-4-4L4 15l-1 6Z"/></svg>
              </button>
              <button
                type="button"
                class="icon option power"
                :class="{ 'is-off': !provider.enabled }"
                :disabled="Boolean(busy)"
                :title="provider.enabled ? t('aiPanel.action.disable', { provider: provider.name }) : t('aiPanel.action.enable', { provider: provider.name })"
                :aria-label="provider.enabled ? t('aiPanel.action.disable', { provider: provider.name }) : t('aiPanel.action.enable', { provider: provider.name })"
                :aria-pressed="provider.enabled"
                @click="toggleProvider(provider)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/></svg>
              </button>
              <button
                type="button"
                class="icon option remove"
                :disabled="Boolean(busy)"
                :title="t('aiPanel.action.remove', { provider: provider.name })"
                :aria-label="t('aiPanel.action.remove', { provider: provider.name })"
                @click="removeProvider(provider)"
              >
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>
              </button>
            </div>
          </li>
        </ul>
        <p v-if="translationNotice" :id="ids.translationNotice" class="ai-warning" role="status">{{ translationNotice }}</p>
      </section>

      <fieldset v-if="editor" class="translation-card ai-connection ai-editor" :disabled="!ready || Boolean(busy)">
        <div class="ai-card-heading">
          <span class="ai-symbol" aria-hidden="true"><svg class="lucide-icon" viewBox="0 0 24 24"><path d="M12 3v3m0 12v3M3 12h3m12 0h3M6 6l2 2m8 8 2 2M6 18l2-2M16 8l2-2"/><rect x="8" y="8" width="8" height="8" rx="2"/></svg></span>
          <div>
            <h2>{{ editor.id ? t('aiPanel.editor.editTitle') : t('aiPanel.editor.addTitle') }}</h2>
            <p>{{ t('aiPanel.editor.description') }}</p>
          </div>
        </div>
        <div class="translation-fields">
          <label v-if="!editor.id">{{ t('aiPanel.editor.preset') }}
            <select :id="ids.provider" v-model="editor.preset" name="preset" @change="choosePreset">
              <option v-for="preset in providerPresets" :key="preset.id" :value="preset.id">{{ presetName(preset) }}</option>
            </select>
          </label>
          <label>{{ t('aiPanel.editor.displayName') }}
            <input :id="ids.name" ref="nameRef" v-model="editor.name" name="name" type="text" required maxlength="128" autocomplete="off" spellcheck="false" :placeholder="t('aiPanel.editor.namePlaceholder')">
          </label>
          <label v-if="editor.id">{{ t('aiPanel.editor.protocol') }}
            <select :id="ids.protocol" v-model="editor.protocol" name="protocol">
              <option v-for="option in protocolOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
            </select>
          </label>
        </div>
        <label v-if="!editor.id">{{ t('aiPanel.editor.protocol') }}
          <select :id="ids.protocol" v-model="editor.protocol" name="protocol">
            <option v-for="option in protocolOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>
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
      <p v-if="status" :id="ids.status" class="ai-status" role="status" :data-state="statusKind">{{ status }}</p>
    </form>
    <div class="settings-card ai-agent">
      <div class="ai-list-heading">
        <div>
          <h2>{{ t('aiPanel.agent.title') }}</h2>
          <p>{{ t('aiPanel.agent.description') }}</p>
        </div>
      </div>
      <div class="model-select-field ai-agent-model">
        <label :for="ids.agentModel">{{ t('aiPanel.agent.model') }}</label>
        <select v-if="agentModelGroups.length" :id="ids.agentModel" :value="agentModelValue" @change="changeAgentModel">
          <optgroup v-for="group in agentModelGroups" :key="group.providerId" :label="group.providerName">
            <option v-for="model in group.models" :key="group.providerId + '::' + model" :value="group.providerId + '::' + model">{{ model }}</option>
          </optgroup>
        </select>
        <p v-else class="ai-agent-hint">{{ t('aiPanel.agent.noModel') }}</p>
      </div>
      <div class="ai-agent-row">
        <span :id="ids.agentPositionLabel">{{ t('aiPanel.agent.position') }}</span>
        <div class="ai-position" role="group" :aria-labelledby="ids.agentPositionLabel">
          <button
            type="button"
            class="icon"
            :class="{ 'is-active': agentPosition === 'left' }"
            :title="t('agent.positionLeft')"
            :aria-label="t('agent.positionLeft')"
            :aria-pressed="agentPosition === 'left'"
            @click="setAgentPosition('left')"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>
          </button>
          <button
            type="button"
            class="icon"
            :class="{ 'is-active': agentPosition === 'right' }"
            :title="t('agent.positionRight')"
            :aria-label="t('agent.positionRight')"
            :aria-pressed="agentPosition === 'right'"
            @click="setAgentPosition('right')"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/></svg>
          </button>
        </div>
      </div>
      <div class="ai-agent-row">
        <label :for="ids.agentMaxSteps">{{ t('aiPanel.agent.maxSteps') }}</label>
        <input
          :id="ids.agentMaxSteps"
          class="ai-steps-input"
          type="number"
          min="1"
          max="100"
          step="1"
          inputmode="numeric"
          :value="agent?.maxSteps ?? 50"
          :disabled="stepsBusy"
          :aria-describedby="ids.agentMaxStepsHint"
          @change="changeMaxSteps"
        >
      </div>
      <p :id="ids.agentMaxStepsHint" class="ai-agent-steps-hint">{{ t('aiPanel.agent.maxStepsHint') }}</p>
      <p v-if="stepsError" class="ai-agent-error" role="alert">{{ stepsError }}</p>
      <div class="ai-agent-row">
        <label :for="ids.agentContextWindow">{{ t('aiPanel.agent.contextWindow') }}</label>
        <input
          :id="ids.agentContextWindow"
          class="ai-steps-input"
          type="number"
          min="1024"
          max="10000000"
          step="1024"
          inputmode="numeric"
          :value="agent?.contextWindow || ''"
          :placeholder="t('aiPanel.agent.contextWindowPlaceholder')"
          :disabled="contextBusy"
          :aria-describedby="ids.agentContextWindowHint"
          @change="changeContextWindow"
        >
      </div>
      <p :id="ids.agentContextWindowHint" class="ai-agent-steps-hint">{{ t('aiPanel.agent.contextWindowHint') }}</p>
      <p v-if="contextError" class="ai-agent-error" role="alert">{{ contextError }}</p>
    </div>
    <div class="settings-card ai-features">
      <div><h2>{{ t('aiPanel.translation.title') }}</h2><p>{{ t('aiPanel.translation.description') }}</p></div>
      <button class="settings-link" @click="act('translation')">{{ t('aiPanel.translation.settings') }} <span aria-hidden="true">→</span></button>
    </div>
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
.ai-form { display: grid; gap: 18px; padding-bottom: 24px; }
.ai-list-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.ai-list-heading h2 { margin: 0; }
.ai-list-heading p { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-empty { margin: 0; color: var(--muted); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.8; }
.ai-provider-list { list-style: none; margin: 0; padding: 0; }
.ai-provider-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 13px 0; border-top: 1px solid var(--line); }
.ai-provider-row:first-child { border-top: 0; }
.ai-provider-row.is-disabled .ai-provider-main { opacity: .62; }
.ai-provider-main { min-width: 0; flex: 1; }
.ai-provider-title { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; }
.ai-provider-name { font-size: calc(14px * var(--ui-font-scale, 1)); font-weight: 600; }
.ai-badge { padding: 2px 7px; border-radius: 999px; font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; background: var(--subtle); color: var(--muted); }
.ai-badge[data-enabled="true"] { color: var(--green); }
.ai-badge.is-used { background: var(--warning); color: var(--text); }
.ai-provider-meta, .ai-provider-models { margin: 5px 0 0; font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--muted); line-height: 1.6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-provider-actions { display: flex; align-items: center; flex: none; gap: 2px; }
.icon { display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border-radius: 7px; color: var(--muted); transition: background .15s ease, color .15s ease; }
.icon .lucide-icon { width: 17px; height: 17px; stroke-width: 1.8; }
.icon:not(:disabled):hover { background: var(--hover); color: var(--text); }
.option.power.is-off { color: var(--danger); }
.option.remove:not(:disabled):hover { background: var(--danger-bg); color: var(--danger); }
.ai-add:not(:disabled):hover, .ai-save:not(:disabled):hover { color: var(--green); }
.ai-add, .ai-save { width: 34px; height: 34px; }
.ai-editor { display: grid; gap: 14px; }
.ai-editor .ai-card-heading { margin-bottom: 0; }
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
.ai-warning { margin: 12px 0 0; padding: 9px 11px; border-radius: 7px; background: var(--warning); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-settings :deep(.translation-key-input input) { padding-inline-end: 60px; }
.ai-key-visibility { position: absolute; inset-inline-end: 5px; top: 50%; transform: translateY(-50%); padding: 6px 8px; border-radius: 4px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.ai-key-visibility:hover { background: var(--surface); color: var(--green); }
.ai-agent { display: grid; gap: 12px; }
.ai-agent .ai-list-heading { margin-bottom: 0; }
.ai-agent-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.ai-agent-row + .ai-agent-row { padding-top: 12px; border-top: 1px solid var(--line); }
.ai-agent-model + .ai-agent-row { padding-top: 12px; border-top: 1px solid var(--line); }
.ai-agent-row > label, .ai-agent-row > span { flex: none; font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 500; }
.ai-steps-input { width: 88px; height: 32px; padding: 0 8px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); color: inherit; font: inherit; font-size: calc(13px * var(--ui-font-scale, 1)); text-align: right; }
.ai-agent-steps-hint { margin: -4px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-agent-error { margin: 0; color: var(--danger); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-agent-hint { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-position { display: flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); }
.ai-position .icon { width: 28px; height: 28px; border-radius: 6px; }
.ai-position .icon.is-active { background: color-mix(in srgb, var(--green) 20%, var(--input)); color: var(--green); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--green) 55%, transparent); }
.ai-position .icon.is-active:hover { background: color-mix(in srgb, var(--green) 28%, var(--input)); color: var(--green); }
.ai-position .icon.is-active .lucide-icon { stroke-width: 2.2; }
@media (max-width: 640px) {
  .translation-fields { grid-template-columns: 1fr; gap: 0; }
  .translation-actions, .ai-editor-actions .translation-actions { justify-content: flex-end; }
  .ai-agent-row { flex-direction: column; align-items: stretch; gap: 8px; }
  .ai-provider-row, .ai-editor-actions { flex-direction: column; align-items: stretch; gap: 10px; }
  .ai-provider-actions { justify-content: flex-end; }
}
@media (prefers-reduced-motion: reduce) { .icon { transition: none; } }

</style>
