<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { act, shortcutText, state } from '../store/browser';
import type { TabState } from '../api/bridge';
import defaultTabIcon from '../../../assets/icons/default-bookmark.svg';
import privateTabIcon from '../../../assets/icons/private-ghost.svg';
import petrelIcon from '../../../assets/branding/petrel-icon-32.png';
import { t } from '../i18n';

const tabsRef = ref<HTMLElement>();
const vertical = computed(() => state.ui.tabBarPosition === 'left');
let stopResize: (() => void) | undefined;

function startResize(event: MouseEvent): void {
  if (!vertical.value) return;
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = state.ui.tabBarWidth || 224;
  const move = (moveEvent: MouseEvent) => {
    act('tab-bar-width', startWidth + moveEvent.clientX - startX);
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    document.body.classList.remove('tabbar-resizing');
    stopResize = undefined;
  };
  stopResize?.();
  document.body.classList.add('tabbar-resizing');
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
  stopResize = up;
}

onBeforeUnmount(() => stopResize?.());

function selectTab(id: number): void {
  act('select', id);
}

function closeTab(id: number): void {
  act('close', id);
}

function tabFavicon(tab: TabState): string {
  if (tab.incognito) return privateTabIcon;
  if (tab.url.startsWith('petrel://')) {
    if (tab.url === 'petrel://about') return petrelIcon;
    return tab.favicon || defaultTabIcon;
  }
  return tab.home ? petrelIcon : tab.favicon || defaultTabIcon;
}

function formatMemory(megabytes: number): string {
  if (!Number.isFinite(megabytes) || megabytes <= 0) return '';
  if (megabytes >= 1024) return (megabytes / 1024).toFixed(1) + ' GB';
  return Math.round(megabytes) + ' MB';
}

function tabTooltip(tab: TabState): string {
  let title = tab.title + (tab.muted ? t('tabbar.mutedSuffix') : '');
  if (!tab.sleeping) return title;
  const saved = formatMemory(tab.sleepMemoryMB ?? 0);
  return title + (saved ? t('tabbar.sleepingSaved', { size: saved }) : t('tabbar.sleepingSuffix'));
}

function onFaviconError(event: Event): void {
  const image = event.target as HTMLImageElement;
  if (image.getAttribute('src') !== defaultTabIcon) image.src = defaultTabIcon;
}

function onTabContext(event: MouseEvent, id: number): void {
  event.preventDefault();
  event.stopPropagation();
  act('tab-context-menu', { id, x: event.clientX, y: event.clientY });
}

function onStripContext(event: MouseEvent): void {
  event.preventDefault();
  act('tab-context-menu', { x: event.clientX, y: event.clientY });
}

function onTabAux(event: MouseEvent, id: number): void {
  if (event.button !== 1) return;
  event.preventDefault();
  act('close', id);
}

watch(() => [state.active, state.tabs.length] as const, async () => {
  await nextTick();
  tabsRef.value?.querySelector<HTMLElement>('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});
</script>

<template>
  <div class="top" :style="vertical ? { width: (state.ui.tabBarWidth || 224) + 'px' } : undefined">
    <div v-if="vertical" class="tabbar-resize" role="separator" aria-orientation="vertical" :title="t('tabbar.resize')" @mousedown="startResize"></div>
    <div class="tabs-scroll">
      <div id="tabs" ref="tabsRef" role="tablist" :aria-label="t('tabbar.list')" :aria-orientation="vertical ? 'vertical' : 'horizontal'" @contextmenu="onStripContext">
        <div
          v-for="tab in state.tabs"
          :key="tab.id"
          class="tab"
          :class="{ active: tab.id === state.active, incognito: tab.incognito, sleeping: tab.sleeping }"
          :data-tab-id="tab.id"
          @contextmenu="onTabContext($event, tab.id)"
          @auxclick="onTabAux($event, tab.id)"
        >
          <button
            type="button"
            class="tab-title"
            role="tab"
            :aria-label="(tab.incognito ? t('tabbar.incognitoPrefix') : '') + tab.title"
            :aria-selected="tab.id === state.active"
            :title="tabTooltip(tab)"
            @click="selectTab(tab.id)"
          >
            <img class="tab-favicon" :src="tabFavicon(tab)" alt="" @error="onFaviconError">
            <span>{{ tab.title }}</span>
          </button>
          <button type="button" class="tab-close" :aria-label="t('tabs.close')" @click="closeTab(tab.id)">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>
      <button id="new" class="icon" :title="t('tabbar.newTabTitle', { shortcut: shortcutText('new-tab', 'Ctrl+T') })" :aria-label="t('tabbar.newTab')" @click="act('new')" @contextmenu="onStripContext">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
      </button>
    </div>
  </div>
</template>
