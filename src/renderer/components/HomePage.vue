<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { activeEngine, defaultGoogleTemplate, engineSpecOf, placeholder } from '../store/engine';
import { act, activeTab, focusAddressInput, state, tabUrl } from '../store/browser';
import type { TopSite } from '../api/bridge';
import petrelIcon from '../../../assets/branding/petrel-icon-160.png';
import { shortcutLabel } from '../utils/platform';
import { t } from '../i18n';

const queryRef = ref<HTMLInputElement>();
let composing = false;
const tab = computed(() => activeTab());
const homeHidden = computed(() => Boolean(state.panel) || Boolean(tab.value?.error) || Boolean(tab.value && !tab.value.home && (tabUrl(tab.value) || tab.value.loading)));

function siteBadge(site: TopSite): string {
  try {
    return new URL(site.url).hostname.replace(/^www\./i, '').charAt(0).toUpperCase();
  } catch {
    return site.title.charAt(0).toUpperCase();
  }
}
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
  const current = activeEngine.value;
  act('navigate', current.id === 'google' && current.template === defaultGoogleTemplate
    ? input.value : { input: input.value, engine: engineSpecOf(current) });
  input.value = '';
  input.blur();
}
</script>

<template>
  <section id="home" :hidden="homeHidden">
    <div class="home-content">
      <h1><img :src="petrelIcon" width="80" height="80" alt="" draggable="false">Petrel</h1>
      <p class="home-slogan">{{ t('home.slogan') }}</p>
      <form id="home-form" class="field home-search" @submit.prevent="submit">
        <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
        <input
          id="query" ref="queryRef" :aria-label="t('home.label')" :placeholder="placeholder" autocomplete="off" spellcheck="false"
          @input="onInput" @compositionstart="composing = true" @compositionend="endComposition" @keydown.enter="onEnter"
        >
        <button :aria-label="t('home.go')" :title="t('home.go')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/>
            <path d="m21.854 2.147-10.94 10.939"/>
          </svg>
        </button>
      </form>
      <div v-if="state.topSites.length" class="shortcuts">
        <button
          v-for="site in state.topSites"
          :key="site.url"
          :title="site.title + '\n' + site.url"
          @click="act('navigate', site.url)"
        >
          <img v-if="site.favicon" :src="site.favicon" width="20" height="20" alt="" draggable="false">
          <b v-else aria-hidden="true">{{ siteBadge(site) }}</b>
          <span>{{ site.title }}</span>
        </button>
      </div>
    </div>
    <div class="home-footer"><kbd>{{ shortcutLabel('Ctrl') }}</kbd> <kbd>L</kbd> <span>{{ t('home.focusAddress') }}</span></div>
  </section>
</template>
