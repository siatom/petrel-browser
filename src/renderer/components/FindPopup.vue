<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type { FindPopupState } from '../api/bridge';
import { setLanguage, t } from '../i18n';
import { applyUiAppearance } from '../ui-appearance';

const state = reactive<FindPopupState>({ query: '', activeMatchOrdinal: 0, matches: 0, dark: false });
const panelRef = ref<HTMLElement>();
const inputRef = ref<HTMLInputElement>();
let resizeObserver: ResizeObserver | undefined;

function act(action: string, value?: unknown): void {
  window.findPopup.act(action, value);
}

function reportSize(): void {
  const height = panelRef.value?.offsetHeight;
  if (height) act('size', Math.ceil(height));
}

const hasQuery = computed(() => state.query.length > 0);
const noResults = computed(() => hasQuery.value && state.matches === 0);
const canStep = computed(() => hasQuery.value && state.matches > 0);
const resultText = computed(() => {
  if (!hasQuery.value) return '';
  return state.matches ? state.activeMatchOrdinal + ' / ' + state.matches : t('find.noResults');
});

function findText(forward: boolean, next: boolean): void {
  act('find', { query: inputRef.value?.value ?? '', forward, next });
}

function onInput(): void {
  findText(true, false);
}

function focusInput(): void {
  const input = inputRef.value;
  if (!input) return;
  input.value = state.query;
  input.focus();
  input.select();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    act('close');
    return;
  }
  if (event.key === 'Enter' && event.shiftKey) {
    event.preventDefault();
    findText(false, true);
  }
}

window.findPopup.onState(next => {
  setLanguage(next.language);
  Object.assign(state, next);
  applyUiAppearance(next.ui);
  document.documentElement.dataset.theme = next.dark ? 'dark' : 'light';
  const input = inputRef.value;
  if (input && document.activeElement !== input && input.value !== next.query) input.value = next.query;
  void nextTick(reportSize);
});

window.findPopup.onFocus(() => {
  void nextTick(focusInput);
});

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  if (panelRef.value) {
    resizeObserver = new ResizeObserver(reportSize);
    resizeObserver.observe(panelRef.value);
    reportSize();
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  resizeObserver?.disconnect();
});
</script>

<template>
  <div class="overlay" @mousedown.self="act('close')">
    <form ref="panelRef" class="find-panel" role="search" :aria-label="t('find.label')" @submit.prevent="findText(true, true)">
      <div class="query-field">
        <input
          id="find-query"
          ref="inputRef"
          type="search"
          maxlength="512"
          :placeholder="t('find.label')"
          :aria-label="t('find.inputLabel')"
          autocomplete="off"
          spellcheck="false"
          @input="onInput"
          @keydown="onKeydown"
        >
        <span id="find-result" class="find-result" :class="{ empty: noResults }" role="status">{{ resultText }}</span>
      </div>
      <span class="divider" aria-hidden="true"></span>
      <button
        id="find-previous"
        class="icon-button"
        type="button"
        :title="t('find.previous')"
        :aria-label="t('find.previousLabel')"
        :disabled="!canStep"
        @mousedown.prevent
        @click="findText(false, true)"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>
      </button>
      <button
        id="find-next"
        class="icon-button"
        type="button"
        :title="t('find.next')"
        :aria-label="t('find.nextLabel')"
        :disabled="!canStep"
        @mousedown.prevent
        @click="findText(true, true)"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </button>
      <button
        id="find-close"
        class="icon-button"
        type="button"
        :title="t('find.close')"
        :aria-label="t('find.closeLabel')"
        @mousedown.prevent
        @click="act('close')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </form>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
:global(#app) { height: 100%; }
.overlay { position: fixed; inset: 0; padding: 12px; }
.find-panel {
  display: flex; align-items: center; gap: 2px;
  width: 320px; min-height: 42px; padding: 4px 5px 4px 12px;
  border: 1px solid var(--line); border-radius: 11px;
  background: var(--surface); box-shadow: 0 10px 28px #0000002b, 0 1px 3px #0000001f;
  color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1));
}
.query-field { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; }
#find-query {
  flex: 1; min-width: 0; height: 28px; padding: 0; border: 0; outline: none;
  background: transparent; color: var(--text);
  font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 20px;
}
#find-query::placeholder { color: var(--placeholder); }
#find-query::-webkit-search-cancel-button,
#find-query::-webkit-search-decoration { display: none; }
.find-result {
  flex: none; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1));
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.find-result.empty { color: var(--danger); }
.divider { flex: none; width: 1px; height: 20px; margin: 0 6px; background: var(--line); }
.icon-button {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px;
  border-radius: 7px; color: var(--muted);
}
.icon-button:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.icon-button:disabled { opacity: .35; }
.icon-button svg {
  width: 16px; height: 16px; fill: none; stroke: currentColor;
  stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
}
</style>
