<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { engine, placeholder } from '../store/engine';
import { act, activeTab, focusAddressInput, state, tabUrl } from '../store/browser';
import petrelIcon from '../../../assets/branding/petrel-icon-v2.png';

const queryRef = ref<HTMLInputElement>();
let composing = false;
const tab = computed(() => activeTab());
const homeHidden = computed(() => Boolean(state.panel) || Boolean(tabUrl(tab.value) || tab.value?.loading));
const shortcuts = [
  { url: 'https://www.wikipedia.org/', label: '维基百科', badge: 'W' },
  { url: 'https://github.com/', label: 'GitHub', badge: 'GH' },
  { url: 'https://www.bing.com/', label: 'Bing', badge: 'B' },
];

function focusQuery(): void {
  if (!homeHidden.value) queryRef.value?.focus();
}

onMounted(focusQuery);
watch(() => [state.active, homeHidden.value] as const, focusQuery, { flush: 'post' });

function transferInput(): void {
  const input = queryRef.value;
  if (!input?.value || composing) return;
  focusAddressInput({
    value: input.value,
    selectionStart: input.selectionStart ?? input.value.length,
    selectionEnd: input.selectionEnd ?? input.value.length,
    selectionDirection: input.selectionDirection ?? 'none',
  });
  input.value = '';
}

function onInput(event: Event): void {
  if (!(event as InputEvent).isComposing) transferInput();
}

function endComposition(): void {
  composing = false;
  transferInput();
}

function onEnter(event: KeyboardEvent): void {
  if (composing || event.isComposing) event.preventDefault();
}

function submit(): void {
  const input = queryRef.value;
  if (!input || composing || !input.value.trim()) return;
  act('navigate', engine.value === 'Google' ? input.value : { input: input.value, engine: engine.value });
  input.value = '';
  input.blur();
}
</script>

<template>
  <section id="home" :hidden="homeHidden">
    <div class="home-content">
      <h1><img :src="petrelIcon" width="80" height="80" alt="" draggable="false">Petrel</h1>
      <p class="home-slogan">轻快浏览，自在探索</p>
      <form id="home-form" class="field home-search" @submit.prevent="submit">
        <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        <input
          id="query" ref="queryRef" aria-label="搜索或输入网址" :placeholder="placeholder" autocomplete="off" spellcheck="false"
          @input="onInput" @compositionstart="composing = true" @compositionend="endComposition" @keydown.enter="onEnter"
        >
        <button aria-label="访问" title="访问">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
        </button>
      </form>
      <div class="shortcuts">
        <button v-for="shortcut in shortcuts" :key="shortcut.url" :data-url="shortcut.url" @click="act('navigate', shortcut.url)">
          <b>{{ shortcut.badge }}</b>{{ shortcut.label }}
        </button>
      </div>
    </div>
    <div class="home-footer"><kbd>Ctrl</kbd> <kbd>L</kbd> <span>聚焦地址栏</span></div>
  </section>
</template>
