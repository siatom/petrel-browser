<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type { SiteControlsState } from '../api/bridge';
import { t } from '../i18n';
import { applyWindowAppearance } from '../bootstrap';

const state = reactive<SiteControlsState>({
  origin: '', host: '', secure: true,
  zoomFactor: 1, canZoomIn: false, canZoomOut: false, canResetZoom: false,
  dark: false,
});
const panelRef = ref<HTMLElement>();
const detailsOpen = ref(false);
const permissionsOpen = ref(false);
let resizeObserver: ResizeObserver | undefined;
let focused = false;

const status = computed(() => state.secure ? t('site.secure') : t('site.insecure'));
const statusDetail = computed(() => state.secure ? t('site.secureDetail') : t('site.insecureDetail'));
const zoomPercent = computed(() => Math.round((state.zoomFactor ?? 1) * 100));

function act(action: string, value?: unknown): void {
  window.siteControls.act(action, value);
}

function reportSize(): void {
  const height = panelRef.value?.offsetHeight;
  if (height) act('size', Math.ceil(height));
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    act('close');
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.site-panel button:not(:disabled)'));
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let next = 0;
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % buttons.length;
  else if (event.key === 'ArrowUp') next = index < 0 ? buttons.length - 1 : (index + buttons.length - 1) % buttons.length;
  else if (event.key === 'End') next = buttons.length - 1;
  buttons[next].focus();
}

watch(detailsOpen, () => void nextTick(reportSize));
watch(permissionsOpen, () => void nextTick(reportSize));
watch(zoomPercent, () => void nextTick(reportSize));
watch(() => state.origin, origin => {
  detailsOpen.value = false;
  permissionsOpen.value = false;
  if (!origin) act('close');
});

window.siteControls.onState(next => {
  applyWindowAppearance({ dark: next.dark, language: next.language, ui: next.ui });
  Object.assign(state, next);
  void nextTick(() => {
    reportSize();
    if (!focused) {
      focused = true;
      document.querySelector<HTMLButtonElement>('.site-panel .row')?.focus();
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
    <div ref="panelRef" class="site-panel" role="dialog" :aria-label="t('site.info')">
      <div class="site-header">
        <strong :title="state.origin">{{ state.host }}</strong>
        <button class="close" type="button" :title="t('site.close')" :aria-label="t('site.close')" @click="act('close')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
      <div class="site-section">
        <button class="row" type="button" :class="{ insecure: !state.secure }" :aria-expanded="detailsOpen" @click="detailsOpen = !detailsOpen">
          <svg v-if="state.secure" class="row-icon" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>
          </svg>
          <svg v-else class="row-icon" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7-2.6"/>
          </svg>
          <span class="row-label">{{ status }}</span>
          <svg class="chevron" :class="{ open: detailsOpen }" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        </button>
        <p v-if="detailsOpen" class="detail">{{ statusDetail }}</p>
      </div>
      <div class="site-section zoom-section">
        <div class="row zoom-row">
          <svg class="row-icon" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3M11 8v6M8 11h6"/>
          </svg>
          <span class="row-label">{{ t('site.zoom') }}</span>
          <div class="zoom-controls" role="group" :aria-label="t('site.zoom')">
            <button class="zoom-button" type="button" :title="t('site.zoomOut')" :aria-label="t('site.zoomOut')" :disabled="!state.canZoomOut" @click="act('zoom-out')">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>
            </button>
            <button class="zoom-value" type="button" :title="t('site.zoomReset')" :aria-label="t('site.zoomReset')" :disabled="!state.canResetZoom" @click="act('zoom-reset')">{{ zoomPercent }}%</button>
            <button class="zoom-button" type="button" :title="t('site.zoomIn')" :aria-label="t('site.zoomIn')" :disabled="!state.canZoomIn" @click="act('zoom-in')">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg>
            </button>
          </div>
        </div>
      </div>
      <div class="site-section">
        <button class="row" type="button" :aria-expanded="permissionsOpen" @click="permissionsOpen = !permissionsOpen">
          <svg class="row-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>
          </svg>
          <span class="row-label">{{ t('site.permissions') }}</span>
          <svg class="chevron" :class="{ open: permissionsOpen }" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        </button>
        <p v-if="permissionsOpen" class="detail">{{ t('site.permissionsDetail') }}</p>
      </div>
      <div class="site-section">
        <button class="row" type="button" @click="act('site-data')">
          <svg class="row-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3a9 9 0 1 0 9 9 5 5 0 0 1-5-5 4 4 0 0 1-4-4Z"/>
            <path d="M8 10h.01M10 16h.01M15 14h.01"/>
          </svg>
          <span class="row-label">{{ t('site.cookies') }}</span>
          <svg class="chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
:global(#app) { height: 100%; }
.overlay { position: fixed; inset: 0; padding: 12px; }
.site-panel {
  width: 320px; padding: 6px; border: 1px solid var(--line); border-radius: 12px;
  background: var(--surface); box-shadow: 0 10px 32px #00000026;
  font-size: calc(13px * var(--ui-font-scale, 1)); color: var(--text);
}
.site-header { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 0 4px 0 12px; }
.site-header strong {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: calc(15px * var(--ui-font-scale, 1)); font-weight: 600;
}
.close {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px;
  border-radius: 7px; color: var(--muted);
}
.close:hover { background: var(--hover); color: var(--text); }
.close svg { width: 16px; height: 16px; }
.row {
  display: flex; align-items: center; gap: 12px; width: 100%; min-height: 42px;
  padding: 0 10px; border-radius: 8px; text-align: left;
}
button.row:hover, button.row:focus-visible { background: var(--hover); outline: none; }
.row-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-icon { flex: none; width: 19px; height: 19px; color: var(--muted); }
.row.insecure .row-icon, .row.insecure .row-label { color: var(--danger); }
.chevron { flex: none; width: 15px; height: 15px; color: var(--muted); transition: transform .15s; }
.chevron.open { transform: rotate(90deg); }
svg { fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.detail { margin: 0 10px 8px 41px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 18px; }
.zoom-controls { display: flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); }
.zoom-button, .zoom-value {
  height: 24px; border-radius: 6px; color: var(--muted);
  font-size: calc(12px * var(--ui-font-scale, 1)); transition: background .15s ease, color .15s ease;
}
.zoom-button { display: grid; place-items: center; width: 26px; }
.zoom-value { min-width: 48px; padding: 0 4px; font-variant-numeric: tabular-nums; }
.zoom-value:not(:disabled) { color: var(--text); }
.zoom-button svg { width: 14px; height: 14px; }
.zoom-button:hover:not(:disabled), .zoom-value:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.zoom-button:disabled, .zoom-value:disabled { opacity: .42; cursor: default; }
@media (prefers-reduced-motion: reduce) { .chevron, .zoom-button, .zoom-value { transition: none; } }
</style>
