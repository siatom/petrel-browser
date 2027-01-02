<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import { t } from '../../i18n';
import AboutSettings from './AboutSettings.vue';
import PageWidthToggle from '../PageWidthToggle.vue';

const panelOpen = computed(() => state.panel === 'about');
</script>

<template>
  <section id="about-panel" :hidden="!panelOpen">
    <div class="page-shell">
      <div class="downloads-heading">
        <h1>{{ t('about.title') }}</h1>
        <div class="page-heading-actions">
          <PageWidthToggle />
          <button class="icon" :aria-label="t('about.close')" @click="act('about')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>
      <AboutSettings :active="panelOpen" />
    </div>
  </section>
</template>
