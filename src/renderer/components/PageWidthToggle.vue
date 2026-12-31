<script setup lang="ts">
import { computed } from 'vue';
import { pageWidthView, togglePageWidth } from '../store/pageWidth';
import { t } from '../i18n';

const wide = computed(() => pageWidthView.mode === 'wide');
const label = computed(() => (wide.value ? t('pageWidth.standard') : t('pageWidth.wide')));
</script>

<template>
  <button
    type="button"
    class="icon page-width-toggle"
    :title="label"
    :aria-label="label"
    :aria-pressed="wide"
    @click="togglePageWidth"
  >
    <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 5v14"/>
      <path d="M21 5v14"/>
      <path d="M7 12h10"/>
      <path d="m9 10-2 2 2 2"/>
      <path d="m15 10 2 2-2 2"/>
    </svg>
  </button>
</template>

<style scoped>
.page-width-toggle { display: grid; place-items: center; flex: none; padding: 0; background: transparent; color: var(--muted); font-size: inherit; }
.page-width-toggle .lucide-icon { width: 17px; height: 17px; stroke-width: 1.8; }
.page-width-toggle:hover { color: var(--text); }
</style>
