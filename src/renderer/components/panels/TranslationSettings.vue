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

const language = ref('简体中文');
const palette = ref(0);
const statusText = ref('');
// 读取完成后才允许修改，避免读到默认值前就把空配置写回去。
const ready = ref(false);
const providers = ref<AIProviderSummary[]>([]);
const currentModel = ref<AIModelSelection | null>(null);
const selectedModel = ref('');
const modelWarning = ref('');
let revision = 0;
let previousStatus: string | undefined;
// 所有修改即时生效：保存请求串行排队，避免快速连续操作时并发写盘乱序覆盖。
let persistChain: Promise<void> = Promise.resolve();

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
  if (!ready.value) return;
  persist({ language: language.value, palette: palette.value, model: selection });
}

function onLanguageChange(event: Event): void {
  if (!ready.value) return;
  const value = (event.target as HTMLSelectElement | null)?.value ?? '';
  if (!languages.includes(value)) return;
  language.value = value;
  persist({ language: value, palette: palette.value });
}

function selectPalette(value: number): void {
  if (!ready.value || palette.value === value) return;
  palette.value = value;
  persist({ language: language.value, palette: value });
}

function fill(settings: TranslationSettings | null | undefined, providerList?: AIProviderSummary[]): void {
  if (settings && languages.includes(settings.language)) language.value = settings.language;
  palette.value = settings?.palette ?? 0;
  if (providerList) providers.value = providerList;
  currentModel.value = settings?.model ?? null;
  const key = currentModel.value ? modelKey(currentModel.value.providerId, currentModel.value.model) : '';
  selectedModel.value = modelOptions.value.some(option => option.key === key) ? key : '';
  modelWarning.value = warningFor(currentModel.value);
}

function persist(value: { language: string; palette: number; model?: AIModelSelection | null }): void {
  const request = ++revision;
  persistChain = persistChain.catch(() => {}).then(async () => {
    try {
      const result = await bridge.manageTranslation('save', value);
      if (request !== revision) return;
      if (result.error) {
        statusText.value = result.error;
        return;
      }
      ready.value = true;
      fill(result.settings, result.providers ?? providers.value);
      statusText.value = t('translation.saved.auto');
    } catch {
      if (request !== revision) return;
      statusText.value = t('common.actionFailed');
    }
  });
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
        ready.value = false;
      }
      return;
    }
    const opening = !wasActive;
    if (!opening && !statusChanged) return;
    const request = ++revision;
    statusText.value = state.translationStatus;
    ready.value = false;
    const result = await bridge.manageTranslation('read');
    if (request !== revision) return;
    if (result.error) {
      statusText.value = result.error;
      return;
    }
    ready.value = true;
    fill(result.settings, result.providers ?? []);
  },
  { immediate: true },
);

// 页面右上角「恢复默认」按钮触发：恢复默认目标语言、配色与未选择翻译模型，同样即时生效。
watch(() => props.resetToken, () => {
  if (!props.active) return;
  language.value = '简体中文';
  palette.value = 0;
  selectedModel.value = '';
  persist({ language: '简体中文', palette: 0, model: null });
});
</script>

<template>
  <div class="translation-settings">
    <div :id="ids.form" class="translation-form">
      <div class="translation-card">
        <h2>{{ t('translation.preferences') }}</h2>
        <p>{{ t('translation.preferencesDescription') }}</p>
        <button type="button" class="settings-link" @click="openSettings('ai')">{{ t('translation.manageModels') }}</button>
        <label class="model-select-field">{{ t('translation.model') }}
          <select :id="ids.model" v-model="selectedModel" name="model" :disabled="!ready || !modelOptions.length" @change="onModelChange">
            <option v-if="!modelOptions.length" value="" disabled>{{ t('translation.noModels') }}</option>
            <optgroup v-for="group in modelGroups" :key="group.providerId" :label="group.providerName">
              <option v-for="option in group.options" :key="option.key" :value="option.key">{{ option.model }}</option>
            </optgroup>
          </select>
        </label>
        <p v-if="modelWarning" :id="ids.warning" class="translation-model-warning" role="status">{{ modelWarning }}</p>
        <label>{{ t('translation.targetLanguage') }}<select v-model="language" name="language" :disabled="!ready" @change="onLanguageChange">
          <option v-for="item in languages" :key="item" :value="item">{{ item }}</option>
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
            :disabled="!ready"
            @click="selectPalette(option.value)"
          >{{ option.label }}<span>{{ t('translation.paletteSample') }}</span></button>
        </div>
      </fieldset>
      <div class="translation-footer">
        <p>{{ t('translation.privacyNote') }}</p>
      </div>
      <p :id="ids.status" class="translation-status" role="status">{{ statusText }}</p>
    </div>
  </div>
</template>

<style scoped>
.translation-model-warning { margin: 10px 0 0 !important; padding: 9px 11px; border-radius: 7px; background: var(--warning); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
</style>
