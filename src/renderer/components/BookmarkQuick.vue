<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type { BookmarkQuickState } from '../api/bridge';
import { t } from '../i18n';
import { applyWindowAppearance } from '../bootstrap';

const state = reactive<BookmarkQuickState>({
  session: 0,
  key: '',
  title: '',
  url: '',
  parentId: '',
  folders: [],
  existingUrls: [],
  dark: false,
});

const panelRef = ref<HTMLElement>();
const nameRef = ref<HTMLInputElement>();
const urlRef = ref<HTMLInputElement>();
const title = ref('');
const url = ref('');
const parentId = ref('');
const error = ref('');
let resizeObserver: ResizeObserver | undefined;

const canSave = computed(() => title.value.trim().length > 0 && url.value.trim().length > 0);

function act(action: string, value?: unknown): void {
  window.bookmarkQuick.act(action, value);
}

function reportSize(): void {
  const height = panelRef.value?.offsetHeight;
  if (height) act('size', Math.ceil(height));
}

function normalizeUrl(value: string): string {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : '';
  } catch {
    return '';
  }
}

function resetFromState(): void {
  title.value = state.title;
  url.value = state.url;
  parentId.value = state.parentId;
  error.value = '';
  void nextTick(() => {
    const input = nameRef.value;
    if (!input) return;
    input.focus();
    input.select();
  });
}

function save(): void {
  const value = title.value.trim();
  if (!value) {
    error.value = t('bookmark.quick.errorName');
    nameRef.value?.focus();
    return;
  }
  const href = normalizeUrl(url.value.trim());
  if (!href) {
    error.value = t('bookmarks.error.invalidUrl');
    urlRef.value?.focus();
    urlRef.value?.select();
    return;
  }
  if (href !== state.url && (state.existingUrls ?? []).includes(href)) {
    error.value = t('bookmarks.error.duplicateUrl');
    urlRef.value?.focus();
    urlRef.value?.select();
    return;
  }
  error.value = '';
  act('save', { key: state.key, title: value, url: href, parentId: parentId.value });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    act('close');
  }
}

watch(() => state.session, () => resetFromState());
watch(title, () => { if (error.value) error.value = ''; });
watch(url, () => { if (error.value) error.value = ''; });

window.bookmarkQuick.onState(next => {
  applyWindowAppearance({ dark: next.dark, language: next.language, ui: next.ui });
  Object.assign(state, next);
  void nextTick(reportSize);
});

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  if (panelRef.value) {
    resizeObserver = new ResizeObserver(reportSize);
    resizeObserver.observe(panelRef.value);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  resizeObserver?.disconnect();
});
</script>

<template>
  <div class="overlay" @mousedown.self="act('close')" @contextmenu.prevent>
    <form ref="panelRef" class="popover" :aria-label="t('bookmark.quick.label')" novalidate @submit.prevent="save">
      <div class="popover-header">
        <strong>{{ t('bookmark.quick.title') }}</strong>
        <button class="close" type="button" :title="t('bookmark.quick.close')" :aria-label="t('bookmark.quick.close')" @click="act('close')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
      <label class="field">
        <span>{{ t('bookmark.quick.name') }}</span>
        <input ref="nameRef" v-model="title" type="text" maxlength="256" autocomplete="off" :aria-invalid="Boolean(error)">
      </label>
      <label class="field">
        <span>{{ t('bookmark.quick.url') }}</span>
        <input ref="urlRef" v-model="url" type="url" maxlength="2048" autocomplete="off" spellcheck="false" :aria-invalid="Boolean(error)">
      </label>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <label class="field">
        <span>{{ t('bookmark.quick.folder') }}</span>
        <select v-model="parentId">
          <option value="">{{ t('bookmark.quick.rootFolder') }}</option>
          <option v-for="folder in state.folders" :key="folder.id" :value="folder.id">{{ folder.path || folder.title }}</option>
        </select>
      </label>
      <div class="actions">
        <button class="remove" type="button" @click="act('remove')">{{ t('bookmark.quick.remove') }}</button>
        <button class="save" type="submit" :disabled="!canSave">{{ t('bookmark.quick.save') }}</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
:global(#app) { height: 100%; }
.overlay { position: fixed; inset: 0; padding: 12px; }
.popover {
  display: grid; gap: 10px; width: 320px; padding: 10px 12px 12px;
  border: 1px solid var(--line); border-radius: 12px;
  background: var(--surface); box-shadow: 0 10px 32px #00000026;
  font-size: calc(13px * var(--ui-font-scale, 1)); color: var(--text);
}
.popover-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 28px; }
.popover-header strong { font-size: calc(14px * var(--ui-font-scale, 1)); font-weight: 600; }
.close {
  display: grid; place-items: center; width: 26px; height: 26px; border-radius: 6px; color: var(--muted);
}
.close:hover { background: var(--hover); color: var(--text); }
.close svg { width: 15px; height: 15px; }
svg { fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.field { display: grid; gap: 5px; }
.field span { color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.field input, .field select {
  width: 100%; min-width: 0; height: 32px; padding: 0 8px;
  border: 1px solid var(--line); border-radius: 7px;
  background: var(--input); color: var(--text);
  font-family: inherit; font-size: calc(13px * var(--ui-font-scale, 1));
}
.field input:focus, .field select:focus { outline: 2px solid var(--focus); outline-offset: -1px; }
.field input[aria-invalid="true"] { border-color: var(--danger); }
.error { margin: -4px 0 0; color: var(--danger); font-size: calc(12px * var(--ui-font-scale, 1)); }
.actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 2px; }
.actions button { height: 30px; padding: 0 12px; border-radius: 7px; font-size: calc(12.5px * var(--ui-font-scale, 1)); }
.remove { color: var(--danger); background: var(--danger-bg); }
.remove:hover { background: color-mix(in srgb, var(--danger) 18%, transparent); }
.save { margin-left: auto; color: #fff; background: var(--primary); font-weight: 600; }
.save:hover:not(:disabled) { filter: brightness(1.06); }
.save:disabled { opacity: .5; cursor: default; }
</style>
