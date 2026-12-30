<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import EngineSettings from './EngineSettings.vue';

const panelOpen = computed(() => state.panel === 'engines');
</script>

<template>
  <section id="engines-panel" :hidden="!panelOpen">
    <div class="downloads-heading">
      <h1>搜索与AI引擎</h1>
      <button id="dismiss-engines" class="icon" aria-label="关闭搜索与AI引擎" @click="act('engines')">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <EngineSettings />
  </section>
</template>

<style scoped>
#engines-panel { height: 100%; overflow: auto; width: min(760px, calc(100% - 70px)); margin: auto; padding: 44px 0; }
</style>
