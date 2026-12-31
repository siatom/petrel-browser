<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import { shortcutLabel } from '../../utils/platform';
import { t } from '../../i18n';
import AISettingsTabs from './AISettingsTabs.vue';
import PageWidthToggle from '../PageWidthToggle.vue';

const panelOpen = computed(() => state.panel === 'ai');
</script>

<template>
  <section id="ai-panel" :hidden="!panelOpen">
    <div class="page-shell">
      <div class="downloads-heading">
        <h1>AI</h1>
        <div class="page-heading-actions">
          <PageWidthToggle />
          <button id="dismiss-ai" class="icon" :title="t('aiPanel.closeWithShortcut', { shortcut: shortcutLabel('Ctrl+Shift+A') })" :aria-label="t('aiPanel.close')" aria-keyshortcuts="Control+Shift+A Meta+Shift+A" @click="act('ai')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>
      <AISettingsTabs :active="panelOpen" id-prefix="ai-" />
    </div>
  </section>
</template>
