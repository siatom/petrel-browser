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

const languages = ['简体中文', '繁體中文', 'English', '日本語', '한국어', 'Français', 'Deutsch', 'Español'];
const paletteOptions = [
  { value: 0, label: '绿色' }, { value: 1, label: '蓝色' }, { value: 2, label: '黄色' },
  { value: 3, label: '橙色' }, { value: 4, label: '紫色' }, { value: 5, label: '灰色' },
];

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
  if (!providers.value.length) return '尚未配置模型提供商，请先打开 AI 设置添加并启用提供商。';
  if (!modelOptions.value.length) return '没有已启用的模型提供商，请先在 AI 设置中启用提供商并维护可用模型。';
  if (!selection) return '尚未选择翻译模型，请从已启用提供商的模型中选择一个并保存。';
  const provider = providers.value.find(item => item.id === selection.providerId);
  if (!provider) return '当前选择的翻译模型不可用：所选提供商已删除，请重新选择。';
  if (!provider.enabled) return '当前选择的翻译模型不可用：提供商“' + provider.name + '”已停用，请重新选择。';
  if (!provider.models.includes(selection.model)) {
    return '当前选择的翻译模型不可用：提供商“' + provider.name + '”未提供模型“' + selection.model + '”，请重新选择。';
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
    statusText.value = '请选择翻译模型后再保存。';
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
      ? '设置已保存，翻译将使用所选模型。返回网页，鼠标指向文字后单按 Ctrl 翻译。'
      : '设置已保存。请选择可用的翻译模型后再使用翻译功能。';
  }
}
</script>

<template>
  <section id="translation-panel" :hidden="!panelOpen">
    <div class="page-shell">
    <div class="downloads-heading">
      <h1>翻译</h1>
      <button
        id="dismiss-translation"
        class="icon"
        :title="'关闭翻译设置 (' + shortcutLabel('Ctrl+Shift+Y') + ')'"
        aria-label="关闭翻译设置"
        aria-keyshortcuts="Control+Shift+Y"
        @click="act('translation')"
      >
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <p class="translation-intro">鼠标指向段落、按钮或菜单，单按 <kbd>Ctrl</kbd> 显示译文，再按一次收起。</p>
    <form id="translation-form" ref="formRef" @submit.prevent="submit">
      <div class="translation-card">
        <h2>翻译偏好</h2>
        <p>从已启用提供商提供的模型中选择一个作为翻译模型。</p>
        <button type="button" class="settings-link" @click="act('ai')">管理 AI 模型</button>
        <label>翻译模型
          <select v-model="selectedModel" name="model" :disabled="!modelOptions.length" @change="onModelChange">
            <option value="" disabled>{{ modelOptions.length ? '请选择翻译模型' : '暂无可用模型' }}</option>
            <optgroup v-if="modelOptions.length" label="已启用提供商提供的模型">
              <option v-for="option in modelOptions" :key="option.key" :value="option.key">{{ option.providerName }} · {{ option.model }}</option>
            </optgroup>
          </select>
        </label>
        <p v-if="modelWarning" id="translation-model-warning" class="translation-model-warning" role="status">{{ modelWarning }}</p>
        <label>目标语言<select ref="languageRef" name="language">
          <option v-for="language in languages" :key="language">{{ language }}</option>
        </select></label>
      </div>
      <fieldset class="translation-card">
        <legend>译文配色</legend>
        <div id="translation-palette" role="group" aria-label="译文配色">
          <button
            v-for="option in paletteOptions"
            :key="option.value"
            type="button"
            :data-palette="option.value"
            :aria-pressed="palette === option.value"
            @click="selectPalette(option.value)"
          >{{ option.label }}<span>清晨，阳光穿过树叶。</span></button>
        </div>
      </fieldset>
      <div class="translation-footer">
        <p>翻译时会将选中的网页文字发送给所选翻译模型对应的接口。</p>
        <div class="translation-actions">
          <button id="translation-save" :disabled="saveDisabled">保存设置</button>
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
