<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import EngineSettings from './EngineSettings.vue';

const panelOpen = computed(() => state.panel === 'engines');
</script>

<template>
  <section id="engines-panel" :hidden="!panelOpen">
    <div class="page-shell">
      <div class="downloads-heading">
        <h1>搜索与AI引擎</h1>
        <button id="dismiss-engines" class="icon" aria-label="关闭搜索与AI引擎" @click="act('engines')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
      <EngineSettings />
    </div>
  </section>
</template>

<style scoped>
#dismiss-engines { display: grid; place-items: center; padding: 0; color: var(--muted); }
#dismiss-engines:hover { background: var(--hover); color: var(--text); }
</style>
