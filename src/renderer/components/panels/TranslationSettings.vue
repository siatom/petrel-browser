<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { openSettings, state } from '../../store/browser';
import {
  bridge,
  type AIModelSelection,
  type AIProviderSummary,
  type TranslationSettings,
} from '../../api/bridge';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string; resetToken?: number }>(), { idPrefix: 'translation-', resetToken: 0 });

// 同一窗口可能同时挂载 petrel://translation 与设置页的翻译分类，用前缀区分元素 ID 避免冲突。
const ids = computed(() => {
  const prefix = props.idPrefix;
  return {
    form: prefix + 'form',
    palette: prefix + 'palette',
    save: prefix + 'save',
    status: prefix + 'status',
    model: prefix + 'model',
    warning: prefix + 'model-warning',
  };
});

const languages = ['简体中文', '繁體中文', 'English', '日本語', '한국어', 'Français', 'Deutsch', 'Español'];
const paletteOptions = computed(() => [
  { value: 0, label: t('translation.palette.green') }, { value: 1, label: t('translation.palette.blue') }, { value: 2, label: t('translation.palette.yellow') },
  { value: 3, label: t('translation.palette.orange') }, { value: 4, label: t('translation.palette.purple') }, { value: 5, label: t('translation.palette.gray') },
]);

interface ModelOption {
  key: string;
  providerId: string;
  providerName: string;
  model: string;
}

const formRef = ref<HTMLFormElement>();
const languageRef = ref<HTMLSelectElement>();
const palette = ref(0);
const statusText = ref('');
const saveDisabled = ref(true);
const providers = ref<AIProviderSummary[]>([]);
const currentModel = ref<AIModelSelection | null>(null);
const selectedModel = ref('');
const modelWarning = ref('');
let revision = 0;
let previousStatus: string | undefined;

function modelKey(providerId: string, model: string): string {
  return JSON.stringify([providerId, model]);
}

function parseModelKey(key: string): AIModelSelection | null {
  if (!key) return null;
  try {
    const value = JSON.parse(key);
    if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string') {
      return { providerId: value[0], model: value[1] };
    }
  } catch {
    // 忽略无法解析的选择值。
  }
  return null;
}

// 翻译模型下拉按模型提供商分组：每个已启用提供商一个 optgroup，分组下展示其可用模型。
const modelGroups = computed(() => providers.value
  .filter(provider => provider.enabled && provider.models.length)
  .map(provider => ({
    providerId: provider.id,
    providerName: provider.name,
    options: provider.models.map(model => ({
      key: modelKey(provider.id, model),
      providerId: provider.id,
      providerName: provider.name,
      model,
    })),
  })));

const modelOptions = computed<ModelOption[]>(() => modelGroups.value.flatMap(group => group.options));

function warningFor(selection: AIModelSelection | null): string {
  if (!providers.value.length) return t('translation.warning.noProviders');
  if (!modelOptions.value.length) return t('translation.warning.noEnabledModels');
  if (!selection) return t('translation.warning.noSelection');
  const provider = providers.value.find(item => item.id === selection.providerId);
  if (!provider) return t('translation.warning.providerRemoved');
  if (!provider.enabled) return t('translation.warning.providerDisabled', { provider: provider.name });
  if (!provider.models.includes(selection.model)) {
    return t('translation.warning.modelMissing', { provider: provider.name, model: selection.model });
  }
  return '';
}

function onModelChange(): void {
  const selection = parseModelKey(selectedModel.value);
  modelWarning.value = selection && modelOptions.value.some(option => option.key === selectedModel.value)
    ? ''
    : warningFor(selection);
}

function selectPalette(value: number): void {
  palette.value = value;
}

function fill(settings: TranslationSettings | null | undefined, providerList?: AIProviderSummary[]): void {
  if (settings) {
    if (languageRef.value) languageRef.value.value = settings.language;
  }
  palette.value = settings?.palette ?? 0;
  if (providerList) providers.value = providerList;
  currentModel.value = settings?.model ?? null;
  const key = currentModel.value ? modelKey(currentModel.value.providerId, currentModel.value.model) : '';
  selectedModel.value = modelOptions.value.some(option => option.key === key) ? key : '';
  modelWarning.value = warningFor(currentModel.value);
}

watch(
  () => [props.active, state.translationStatus] as const,
  async ([active], previous) => {
    const wasActive = previous?.[0] === true;
    const statusChanged = previousStatus !== state.translationStatus;
    previousStatus = state.translationStatus;
    if (!active) {
      if (wasActive) {
        revision++;
        formRef.value?.reset();
      }
      return;
    }
    const opening = !wasActive;
    if (!opening && !statusChanged) return;
    const request = ++revision;
    statusText.value = state.translationStatus;
    saveDisabled.value = true;
    const result = await bridge.manageTranslation('read');
    if (request !== revision) return;
    saveDisabled.value = Boolean(result.error);
    if (result.error) statusText.value = result.error;
    else fill(result.settings, result.providers ?? []);
  },
  { immediate: true },
);

// 页面右上角「恢复默认」按钮触发：恢复默认目标语言、配色与未选择翻译模型。
watch(() => props.resetToken, () => {
  if (props.active) void resetDefaults();
});

async function resetDefaults(): Promise<void> {
  const request = ++revision;
  saveDisabled.value = true;
  try {
    const result = await bridge.manageTranslation('save', { language: '简体中文', palette: 0, model: null });
    if (request !== revision) return;
    saveDisabled.value = false;
    if (result.error) {
      statusText.value = result.error;
      return;
    }
    fill(result.settings, result.providers ?? providers.value);
    statusText.value = t('translation.saved.withoutModel');
  } catch {
    if (request !== revision) return;
    saveDisabled.value = false;
    statusText.value = t('common.actionFailed');
  }
}

async function submit(): Promise<void> {
  const form = formRef.value;
  if (!form) return;
  if (modelOptions.value.length && !selectedModel.value) {
    statusText.value = t('translation.error.selectModelFirst');
    return;
  }
  saveDisabled.value = true;
  const request = revision;
  const value = Object.fromEntries(new FormData(form)) as Record<string, string>;
  const model = parseModelKey(selectedModel.value);
  const result = await bridge.manageTranslation('save', { language: value.language, palette: palette.value, model });
  if (request !== revision) return;
  saveDisabled.value = false;
  if (result.error) statusText.value = result.error;
  else {
    fill(result.settings, result.providers ?? providers.value);
    statusText.value = model
      ? t('translation.saved.withModel')
      : t('translation.saved.withoutModel');
  }
}
</script>

<template>
  <div class="translation-settings">
    <form :id="ids.form" ref="formRef" class="translation-form" @submit.prevent="submit">
      <div class="translation-card">
        <h2>{{ t('translation.preferences') }}</h2>
        <p>{{ t('translation.preferencesDescription') }}</p>
        <button type="button" class="settings-link" @click="openSettings('ai')">{{ t('translation.manageModels') }}</button>
        <label class="model-select-field">{{ t('translation.model') }}
          <select :id="ids.model" v-model="selectedModel" name="model" :disabled="!modelOptions.length" @change="onModelChange">
            <option v-if="!modelOptions.length" value="" disabled>{{ t('translation.noModels') }}</option>
            <optgroup v-for="group in modelGroups" :key="group.providerId" :label="group.providerName">
              <option v-for="option in group.options" :key="option.key" :value="option.key">{{ option.model }}</option>
            </optgroup>
          </select>
        </label>
        <p v-if="modelWarning" :id="ids.warning" class="translation-model-warning" role="status">{{ modelWarning }}</p>
        <label>{{ t('translation.targetLanguage') }}<select ref="languageRef" name="language">
          <option v-for="language in languages" :key="language">{{ language }}</option>
        </select></label>
      </div>
      <fieldset class="translation-card">
        <legend>{{ t('translation.paletteLabel') }}</legend>
        <div :id="ids.palette" class="translation-palette" role="group" :aria-label="t('translation.paletteLabel')">
          <button
            v-for="option in paletteOptions"
            :key="option.value"
            type="button"
            :data-palette="option.value"
            :aria-pressed="palette === option.value"
            @click="selectPalette(option.value)"
          >{{ option.label }}<span>{{ t('translation.paletteSample') }}</span></button>
        </div>
      </fieldset>
      <div class="translation-footer">
        <p>{{ t('translation.privacyNote') }}</p>
        <div class="translation-actions">
          <button :id="ids.save" class="translation-save" :disabled="saveDisabled">{{ t('translation.save') }}</button>
        </div>
      </div>
      <p :id="ids.status" class="translation-status" role="status">{{ statusText }}</p>
    </form>
  </div>
</template>

<style scoped>
.translation-model-warning { margin: 10px 0 0 !important; padding: 9px 11px; border-radius: 7px; background: var(--warning); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
</style>
