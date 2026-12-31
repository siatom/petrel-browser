<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import { shortcutLabel } from '../../utils/platform';
import { t } from '../../i18n';
import TranslationSettings from './TranslationSettings.vue';
import PageWidthToggle from '../PageWidthToggle.vue';

const panelOpen = computed(() => state.panel === 'translation');
</script>

<template>
  <section id="translation-panel" :hidden="!panelOpen">
    <div class="page-shell">
      <div class="downloads-heading">
        <h1>{{ t('translation.title') }}</h1>
        <div class="page-heading-actions">
          <PageWidthToggle />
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
      </div>
      <TranslationSettings :active="panelOpen" />
    </div>
  </section>
</template>
