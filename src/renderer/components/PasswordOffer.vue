<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../store/browser';

const site = computed(() => state.offer ? [state.offer.origin, state.offer.username].filter(Boolean).join(' · ') : '');
</script>

<template>
  <div id="password-offer" :hidden="!state.offer">
    <strong>保存密码？</strong><span id="password-offer-site">{{ site }}</span>
    <button id="password-accept" @click="act('password-accept')">保存</button>
    <button id="password-dismiss" @click="act('password-dismiss')">暂不</button>
  </div>
</template>
