<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { bridge, type TranslationSettings } from '../../api/bridge';
import { shortcutLabel } from '../../utils/platform';

const languages = ['简体中文', '繁體中文', 'English', '日本語', '한국어', 'Français', 'Deutsch', 'Español'];
const paletteOptions = [
  { value: 0, label: '绿色' }, { value: 1, label: '蓝色' }, { value: 2, label: '黄色' },
  { value: 3, label: '橙色' }, { value: 4, label: '紫色' }, { value: 5, label: '灰色' },
];

const panelOpen = computed(() => state.panel === 'translation');
const formRef = ref<HTMLFormElement>();
const languageRef = ref<HTMLSelectElement>();
const palette = ref(0);
const statusText = ref('');
const saveDisabled = ref(true);
let revision = 0;
let previousStatus: string | undefined;

function selectPalette(value: number): void {
  palette.value = value;
}

function fill(settings: TranslationSettings | null | undefined): void {
  formRef.value?.reset();
  if (settings) {
    if (languageRef.value) languageRef.value.value = settings.language;
  }
  palette.value = settings?.palette ?? 0;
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
    else fill(result.settings);
  },
  { immediate: true },
);

async function submit(): Promise<void> {
  const form = formRef.value;
  if (!form) return;
  saveDisabled.value = true;
  const request = revision;
  const value = Object.fromEntries(new FormData(form)) as Record<string, string>;
  const result = await bridge.manageTranslation('save', { ...value, palette: palette.value });
  if (request !== revision) return;
  saveDisabled.value = false;
  if (result.error) statusText.value = result.error;
  else {
    fill(result.settings);
    statusText.value = '设置已保存。返回网页，鼠标指向文字后单按 Ctrl 翻译。';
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
        <p>翻译使用 AI 设置中保存的模型。</p>
        <button type="button" class="settings-link" @click="act('ai')">管理 AI 模型</button>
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
        <p>翻译时会将选中的网页文字发送给 AI 设置中保存的接口。</p>
        <div class="translation-actions">
          <button id="translation-save" :disabled="saveDisabled">保存设置</button>
        </div>
      </div>
      <p id="translation-status" role="status">{{ statusText }}</p>
    </form>
    </div>
  </section>
</template>
