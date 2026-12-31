<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { act, onFindFocus, state } from '../store/browser';
import { t } from '../i18n';

const inputRef = ref<HTMLInputElement>();
const find = computed(() => state.find);
const resultText = computed(() => find.value?.query ? find.value.activeMatchOrdinal + ' / ' + find.value.matches : '');

watch(() => state.find, current => {
  const input = inputRef.value;
  if (!input || !current) return;
  if (document.activeElement !== input) input.value = current.query;
});

onFindFocus(() => {
  inputRef.value?.focus();
  inputRef.value?.select();
});

function findText(forward: boolean, next: boolean): void {
  act('find', { query: inputRef.value?.value ?? '', forward, next });
}

function onInput(): void {
  findText(true, false);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || !event.shiftKey) return;
  event.preventDefault();
  findText(false, true);
}
</script>

<template>
  <form id="find-bar" role="search" :aria-label="t('find.label')" :hidden="!find" @submit.prevent="findText(true, true)">
    <input
      id="find-query"
      ref="inputRef"
      type="search"
      maxlength="512"
      :placeholder="t('find.label')"
      :aria-label="t('find.inputLabel')"
      autocomplete="off"
      @input="onInput"
      @keydown="onKeydown"
    >
    <span id="find-result" role="status">{{ resultText }}</span>
    <button id="find-previous" type="button" :title="t('find.previous')" :aria-label="t('find.previousLabel')" @click="findText(false, true)">
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>
    </button>
    <button id="find-next" type="submit" :title="t('find.next')" :aria-label="t('find.nextLabel')">
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>
    <button id="find-close" type="button" :title="t('find.close')" :aria-label="t('find.closeLabel')" @click="act('find-close')">
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
    </button>
  </form>
</template>
