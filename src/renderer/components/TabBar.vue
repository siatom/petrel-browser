<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { act, state } from '../store/browser';
import type { TabState } from '../api/bridge';
import defaultTabIcon from '../../../assets/icons/default-bookmark.svg';
import privateTabIcon from '../../../assets/icons/private-ghost.svg';
import petrelIcon from '../../../assets/branding/petrel-icon-32.png';
import { shortcutLabel } from '../utils/platform';

const tabsRef = ref<HTMLElement>();
const themeLabels = { system: '跟随系统', light: '浅色', dark: '深色' } as const;

const themeLabel = computed(() => themeLabels[state.theme.mode] ?? themeLabels.system);
const themeTitle = computed(() => state.theme.message || '主题：' + themeLabel.value);

function openThemeMenu(event: MouseEvent): void {
  const { left, bottom } = (event.currentTarget as HTMLElement).getBoundingClientRect();
  act('theme-menu', { x: left, y: bottom + 4 });
}

function selectTab(id: number): void {
  act('select', id);
}

function closeTab(id: number): void {
  act('close', id);
}

function tabFavicon(tab: TabState): string {
  if (tab.incognito) return privateTabIcon;
  return tab.home ? petrelIcon : tab.favicon || defaultTabIcon;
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
  <div class="top">
    <div id="tabs" ref="tabsRef" role="tablist" aria-label="标签页" @contextmenu="onStripContext">
      <div
        v-for="tab in state.tabs"
        :key="tab.id"
        class="tab"
        :class="{ active: tab.id === state.active, incognito: tab.incognito }"
        :data-tab-id="tab.id"
        @contextmenu="onTabContext($event, tab.id)"
        @auxclick="onTabAux($event, tab.id)"
      >
        <button
          type="button"
          class="tab-title"
          role="tab"
          :aria-label="(tab.incognito ? '无痕 · ' : '') + tab.title"
          :aria-selected="tab.id === state.active"
          :title="tab.title + (tab.muted ? ' · 已静音' : '')"
          @click="selectTab(tab.id)"
        >
          <img class="tab-favicon" :src="tabFavicon(tab)" alt="" @error="onFaviconError">
          <span>{{ tab.title }}</span>
        </button>
        <button type="button" class="tab-close" aria-label="关闭标签页" @click="closeTab(tab.id)">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </div>
    <button id="new" class="icon" :title="'新标签页 (' + shortcutLabel('Ctrl+T') + ')'" aria-label="新标签页" @click="act('new')" @contextmenu="onStripContext">
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
    </button>
    <button
      id="theme"
      class="icon"
      :title="themeTitle"
      :aria-label="'切换主题，当前' + themeLabel"
      aria-haspopup="menu"
      :data-mode="state.theme.mode"
      @click="openThemeMenu"
    >
      <svg class="theme-system" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>
      <svg class="theme-light" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>
      <svg class="theme-dark" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 13A8.5 8.5 0 0 1 11 3.5 8.5 8.5 0 1 0 20.5 13Z"/></svg>
    </button>
    <span id="theme-status" class="sr-only" role="status">{{ state.theme.message }}</span>
  </div>
</template>
