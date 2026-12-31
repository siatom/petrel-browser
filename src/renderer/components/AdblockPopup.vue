<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type { AdblockPopupState } from '../api/bridge';
import { setLanguage, t } from '../i18n';
import { applyUiAppearance } from '../ui-appearance';

const state = reactive<AdblockPopupState>({ host: '', url: '', count: 0, domainCount: 0, items: [], rulesLabel: '', dark: false });
const panelRef = ref<HTMLElement>();
let resizeObserver: ResizeObserver | undefined;
let focused = false;

function act(action: string, value?: unknown): void {
  window.adblockPopup.act(action, value);
}

function reportSize(): void {
  const height = panelRef.value?.offsetHeight;
  if (height) act('size', Math.ceil(height));
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    act('close');
  }
}

window.adblockPopup.onState(next => {
  setLanguage(next.language);
  Object.assign(state, next);
  applyUiAppearance(next.ui);
  document.documentElement.dataset.theme = next.dark ? 'dark' : 'light';
  void nextTick(() => {
    reportSize();
    if (!focused) {
      focused = true;
      document.querySelector<HTMLButtonElement>('.adblock-panel .close')?.focus();
    }
  });
});

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  if (panelRef.value) {
    resizeObserver = new ResizeObserver(reportSize);
    resizeObserver.observe(panelRef.value);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  resizeObserver?.disconnect();
});
</script>

<template>
  <div class="overlay" @mousedown.self="act('close')">
    <div ref="panelRef" class="adblock-panel" role="dialog" :aria-label="t('adblock.title')">
      <header class="panel-header">
        <span class="shield" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>
            <path d="m9 12 2 2 4-4"/>
          </svg>
        </span>
        <div class="panel-titles">
          <strong>{{ t('adblock.title') }}</strong>
          <span :title="state.url">{{ state.host }}</span>
        </div>
        <button class="close" type="button" :title="t('site.close')" :aria-label="t('site.close')" @click="act('close')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </header>
      <section class="stats">
        <div class="stats-count">
          <span class="stats-number">{{ state.count }}</span>
          <span class="stats-unit">{{ t('adblock.unit') }}</span>
        </div>
        <p>{{ t('adblock.summary', { domains: state.domainCount }) }}</p>
      </section>
      <section v-if="state.items.length" class="blocked">
        <h2>{{ t('adblock.blocked') }}</h2>
        <ul class="item-list">
          <li v-for="item in state.items" :key="item.url" class="item" :title="item.url">
            <div class="item-main">
              <span class="item-host">{{ item.host }}</span>
              <span class="item-path">{{ item.path }}</span>
            </div>
            <span v-if="item.count > 1" class="item-count">×{{ item.count }}</span>
          </li>
        </ul>
      </section>
      <footer class="panel-footer">{{ t('adblock.rulesLabel', { rules: state.rulesLabel || t('adblock.none') }) }}</footer>
    </div>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
:global(#app) { height: 100%; }
.overlay { position: fixed; inset: 0; padding: 12px; }
.adblock-panel {
  width: 360px; padding: 6px; border: 1px solid var(--line); border-radius: 12px;
  background: var(--surface); box-shadow: 0 10px 32px #00000026;
  font-size: calc(13px * var(--ui-font-scale, 1)); color: var(--text);
}
.panel-header { display: flex; align-items: center; gap: 10px; min-height: 42px; padding: 0 4px 0 10px; }
.shield {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px;
  border-radius: 8px; background: var(--subtle); color: var(--green);
}
.shield svg { width: 17px; height: 17px; }
.panel-titles { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.panel-titles strong { font-size: calc(14.5px * var(--ui-font-scale, 1)); font-weight: 620; line-height: 19px; }
.panel-titles span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 16px; }
.close {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px;
  border-radius: 7px; color: var(--muted);
}
.close:hover { background: var(--hover); color: var(--text); }
.close svg { width: 16px; height: 16px; }
.stats {
  margin: 2px 4px 6px; padding: 12px 14px; border-radius: 9px;
  background: var(--subtle); display: flex; align-items: center; gap: 14px;
}
.stats-count { flex: none; display: flex; align-items: baseline; gap: 4px; color: var(--green); }
.stats-number { font-size: calc(28px * var(--ui-font-scale, 1)); font-weight: 660; line-height: 32px; font-variant-numeric: tabular-nums; }
.stats-unit { font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--muted); }
.stats p { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 18px; }
.blocked { margin: 0 4px; }
.blocked h2 {
  margin: 0; padding: 8px 8px 6px; font-size: calc(11.5px * var(--ui-font-scale, 1)); font-weight: 600;
  color: var(--muted); letter-spacing: .02em;
}
.item-list {
  margin: 0; padding: 0; list-style: none; max-height: 240px; overflow-y: auto;
  border-top: 1px solid var(--line);
}
.item-list::-webkit-scrollbar { width: 6px; }
.item-list::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--muted) 45%, transparent); border-radius: 3px; }
.item-list::-webkit-scrollbar-track { background: transparent; }
.item { display: flex; align-items: center; gap: 10px; padding: 8px; border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent); }
.item:last-child { border-bottom: 0; }
.item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.item-host { font-size: calc(12.5px * var(--ui-font-scale, 1)); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-path { color: var(--muted); font-size: calc(11.5px * var(--ui-font-scale, 1)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-count {
  flex: none; padding: 2px 6px; border-radius: 6px; background: var(--hover);
  color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); font-variant-numeric: tabular-nums;
}
.panel-footer { padding: 8px 12px 4px; color: var(--muted); font-size: calc(11.5px * var(--ui-font-scale, 1)); }
svg { fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
</style>
