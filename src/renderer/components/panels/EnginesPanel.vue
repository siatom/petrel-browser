<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import EngineSettings from './EngineSettings.vue';
import PageWidthToggle from '../PageWidthToggle.vue';
import { t } from '../../i18n';

const panelOpen = computed(() => state.panel === 'engines');
</script>

<template>
  <section id="engines-panel" :hidden="!panelOpen">
    <div class="page-shell">
      <div class="downloads-heading">
        <h1>{{ t('engines.title') }}</h1>
        <div class="page-heading-actions">
          <PageWidthToggle />
          <button id="dismiss-engines" class="icon" :aria-label="t('engines.close')" @click="act('engines')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>
      <EngineSettings />
    </div>
  </section>
</template>

<style scoped>
#dismiss-engines { display: grid; place-items: center; padding: 0; color: var(--muted); }
#dismiss-engines:hover { background: var(--hover); color: var(--text); }
</style>
