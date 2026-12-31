<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../store/browser';
import { t } from '../i18n';

const site = computed(() => state.offer ? [state.offer.origin, state.offer.username].filter(Boolean).join(' · ') : '');
</script>

<template>
  <div id="password-offer" :hidden="!state.offer">
    <strong>{{ t('passwords.offer.title') }}</strong><span id="password-offer-site">{{ site }}</span>
    <button id="password-accept" @click="act('password-accept')">{{ t('passwords.offer.save') }}</button>
    <button id="password-dismiss" @click="act('password-dismiss')">{{ t('passwords.offer.dismiss') }}</button>
  </div>
</template>
