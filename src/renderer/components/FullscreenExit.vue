<script setup lang="ts">
import { t } from '../i18n';

declare global {
  interface Window {
    fullscreenExit: { exit(): void };
  }
}

function exit(): void {
  window.fullscreenExit.exit();
}
</script>

<template>
  <div class="overlay">
    <button class="exit-button" type="button" :title="t('fullscreen.exitTitle')" :aria-label="t('fullscreen.exit')" @click="exit">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M8 3v3a2 2 0 0 1-2 2H3"/>
        <path d="M21 8h-3a2 2 0 0 1-2-2V3"/>
        <path d="M3 16h3a2 2 0 0 1 2 2v3"/>
        <path d="M16 21v-3a2 2 0 0 1 2-2h3"/>
      </svg>
    </button>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
.overlay { height: 100%; padding: 8px; display: grid; place-items: center; }
.exit-button {
  display: grid; place-items: center; width: 38px; height: 38px; padding: 0;
  border: 1px solid color-mix(in srgb, var(--line) 80%, transparent); border-radius: 50%;
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  box-shadow: 0 4px 16px #00000026, 0 1px 2px #00000014;
  color: var(--text); backdrop-filter: blur(12px);
  transition: background .15s ease, box-shadow .15s ease, transform .15s ease;
}
.exit-button:hover { background: var(--hover); box-shadow: 0 6px 20px #00000030, 0 1px 2px #00000014; }
.exit-button:active { background: var(--pressed); transform: scale(.94); }
.exit-button:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 2px; }
svg {
  width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor;
  stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
}
</style>
