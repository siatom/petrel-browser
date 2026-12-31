<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import {
  bridge,
  type AIModelSelection,
  type AIProviderSummary,
  type TranslationSettings,
} from '../../api/bridge';
import { shortcutLabel } from '../../utils/platform';
import { t } from '../../i18n';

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

const panelOpen = computed(() => state.panel === 'translation');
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

const modelOptions = computed<ModelOption[]>(() => {
  const options: ModelOption[] = [];
  for (const provider of providers.value) {
    if (!provider.enabled) continue;
    for (const model of provider.models) {
      options.push({
        key: modelKey(provider.id, model),
        providerId: provider.id,
        providerName: provider.name,
        model,
      });
    }
  }
  return options;
});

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
  () => [state.panel, state.translationStatus] as const,
  async ([panel], previous) => {
    const wasOpen = previous?.[0] === 'translation';
    const statusChanged = previousStatus !== state.translationStatus;
    previousStatus = state.translationStatus;
    const open = panel === 'translation';
    if (!open) {
      if (wasOpen) {
        revision++;
        formRef.value?.reset();
      }
      return;
    }
    const opening = !wasOpen;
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
  <section id="translation-panel" :hidden="!panelOpen">
    <div class="page-shell">
    <div class="downloads-heading">
      <h1>{{ t('translation.title') }}</h1>
      <button
        id="dismiss-translation"
        class="icon"
        :title="t('translation.closeWithShortcut', { shortcut: shortcutLabel('Ctrl+Shift+Y') })"
        :aria-label="t('translation.close')"
        aria-keyshortcuts="Control+Shift+Y"
        @click="act('translation')"
      >
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <p class="translation-intro">{{ t('translation.introBefore') }} <kbd>Ctrl</kbd> {{ t('translation.introAfter') }}</p>
    <form id="translation-form" ref="formRef" @submit.prevent="submit">
      <div class="translation-card">
        <h2>{{ t('translation.preferences') }}</h2>
        <p>{{ t('translation.preferencesDescription') }}</p>
        <button type="button" class="settings-link" @click="act('ai')">{{ t('translation.manageModels') }}</button>
        <label>{{ t('translation.model') }}
          <select v-model="selectedModel" name="model" :disabled="!modelOptions.length" @change="onModelChange">
            <option value="" disabled>{{ modelOptions.length ? t('translation.selectModel') : t('translation.noModels') }}</option>
            <optgroup v-if="modelOptions.length" :label="t('translation.enabledModels')">
              <option v-for="option in modelOptions" :key="option.key" :value="option.key">{{ option.providerName }} · {{ option.model }}</option>
            </optgroup>
          </select>
        </label>
        <p v-if="modelWarning" id="translation-model-warning" class="translation-model-warning" role="status">{{ modelWarning }}</p>
        <label>{{ t('translation.targetLanguage') }}<select ref="languageRef" name="language">
          <option v-for="language in languages" :key="language">{{ language }}</option>
        </select></label>
      </div>
      <fieldset class="translation-card">
        <legend>{{ t('translation.paletteLabel') }}</legend>
        <div id="translation-palette" role="group" :aria-label="t('translation.paletteLabel')">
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
          <button id="translation-save" :disabled="saveDisabled">{{ t('translation.save') }}</button>
        </div>
      </div>
      <p id="translation-status" role="status">{{ statusText }}</p>
    </form>
    </div>
  </section>
</template>

<style scoped>
.translation-model-warning { margin: 10px 0 0 !important; padding: 9px 11px; border-radius: 7px; background: var(--warning); color: var(--text); font-size: 12px; line-height: 1.7; }
</style>
