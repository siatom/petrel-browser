<script setup lang="ts">
import { computed } from 'vue';
import { act, activeTab, state } from '../store/browser';
import { t } from '../i18n';

const tab = computed(() => activeTab());
const errorHidden = computed(() => Boolean(state.panel) || !tab.value?.error);
const failedUrl = computed(() => tab.value?.error ?? '');
</script>

<template>
  <section id="error" class="error" :hidden="errorHidden">
    <h1>{{ t('error.title') }}</h1><p id="failed-url">{{ failedUrl }}</p>
    <button id="retry" @click="act('reload')">{{ t('error.retry') }}</button>
  </section>
</template>
