<script setup lang="ts">
import { computed } from 'vue';
import { act, activeTab, downloads, state, tabUrl } from '../store/browser';
import AddressBar from './AddressBar.vue';
import { isMac, shortcutLabel } from '../utils/platform';
import { t } from '../i18n';

const tab = computed(() => activeTab());
const url = computed(() => tabUrl(tab.value));
const backDisabled = computed(() => !tab.value?.back);
const forwardDisabled = computed(() => !tab.value?.forward);
const loading = computed(() => Boolean(tab.value?.loading));
const reloadDisabled = computed(() => Boolean(state.panel) || !(url.value || loading.value));
const reloadLabel = computed(() => loading.value ? t('toolbar.stop') : t('toolbar.reload'));
const reloadTitle = computed(() => loading.value ? t('toolbar.stopTitle') : t('toolbar.reloadTitle', { shortcut: shortcutLabel('Ctrl+R') }));
const backTitle = computed(() => t('toolbar.backTitle', { shortcut: isMac ? '⌘[' : 'Alt+←' }));
const forwardTitle = computed(() => t('toolbar.forwardTitle', { shortcut: isMac ? '⌘]' : 'Alt+→' }));
const toolsTitle = computed(() => t('toolbar.toolsTitle', { shortcut: isMac ? 'F10' : 'Alt+F' }));
const agentTitle = computed(() => t('toolbar.agentTitle', { shortcut: shortcutLabel('F8') }));
const ongoing = computed(() => downloads.rows.filter(row => row.state === 'active' || row.state === 'paused').length);
const toolsLabel = computed(() => ongoing.value ? t('toolbar.toolsLabelOngoing', { count: ongoing.value }) : t('toolbar.toolsLabel'));
const bookmarked = computed(() => state.bookmarks.some(item => item.url === url.value));
const bookmarkDisabled = computed(() => Boolean(tab.value?.error) || !/^https?:\/\//i.test(url.value));
const bookmarkVisible = computed(() => !bookmarkDisabled.value && !tab.value?.home);
const bookmarkLabel = computed(() => bookmarked.value ? t('toolbar.bookmarkRemove') : t('toolbar.bookmarkAdd'));
const bookmarkTitle = computed(() => bookmarkLabel.value + ' (' + shortcutLabel('Ctrl+D') + ')');
</script>

<template>
  <div class="toolbar">
    <div class="navigation-actions" role="group" :aria-label="t('toolbar.navigation')">
      <button
        id="back"
        class="icon navigation-button"
        :title="backTitle"
        :aria-label="t('toolbar.back')"
        :aria-keyshortcuts="isMac ? 'Meta+BracketLeft' : 'Alt+ArrowLeft'"
        :disabled="backDisabled"
        @click="act('back')"
      >
        <svg class="navigation-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 19-7-7 7-7M19 12H5"/></svg>
        <span class="sr-only">{{ t('toolbar.back') }}</span>
      </button>
      <button
        id="forward"
        class="icon navigation-button"
        :title="forwardTitle"
        :aria-label="t('toolbar.forward')"
        :aria-keyshortcuts="isMac ? 'Meta+BracketRight' : 'Alt+ArrowRight'"
        :disabled="forwardDisabled"
        @click="act('forward')"
      >
        <svg class="navigation-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 5 7 7-7 7M5 12h14"/></svg>
        <span class="sr-only">{{ t('toolbar.forward') }}</span>
      </button>
      <button
        id="reload"
        class="icon navigation-button"
        :class="{ loading }"
        :title="reloadTitle"
        :aria-label="reloadLabel"
        aria-keyshortcuts="Control+R"
        :disabled="reloadDisabled"
        @click="act('reload')"
      >
        <svg class="navigation-glyph reload-glyph" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/>
          <path d="M21 3v5h-5"/>
        </svg>
        <svg class="navigation-glyph stop-glyph" viewBox="0 0 24 24" aria-hidden="true"><rect width="12" height="12" x="6" y="6" rx="1"/></svg>
        <span class="sr-only">{{ reloadLabel }}</span>
      </button>
    </div>
    <div class="address-area">
      <button
        v-if="bookmarkVisible"
        type="button"
        class="icon bookmark-star"
        :class="{ 'is-bookmarked': bookmarked }"
        id="bookmark-toggle"
        :aria-label="bookmarkLabel"
        :aria-pressed="bookmarked"
        :title="bookmarkTitle"
        @click="act('bookmark-toggle')"
      >
        <svg class="lucide-icon bookmark-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>
      </button>
      <AddressBar />
    </div>
    <button
      id="agent"
      class="icon"
      :title="agentTitle"
      :aria-label="t('toolbar.agent')"
      aria-keyshortcuts="F8"
      :aria-expanded="state.agent.open"
      @click="act('agent-toggle')"
    >
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 8V4H8"/>
        <rect width="16" height="12" x="4" y="8" rx="2"/>
        <path d="M2 14h2M20 14h2M15 13v2M9 13v2"/>
      </svg>
    </button>
    <button
      id="tools"
      class="icon"
      :title="toolsTitle"
      :aria-label="toolsLabel"
      aria-haspopup="menu"
      :aria-expanded="state.toolsOpen"
      @click="act('tools')"
    >
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18M3 12h18M3 19h18"/></svg>
      <b id="count" aria-hidden="true" :hidden="!ongoing">{{ ongoing }}</b>
    </button>
    <span class="load-progress" :class="{ active: loading }" aria-hidden="true"></span>
  </div>
</template>

<style scoped>
.toolbar { position: relative; }
.load-progress {
  position: absolute; left: 0; right: 0; bottom: 0; height: 2px; overflow: hidden;
  pointer-events: none; opacity: 0; transition: opacity .15s ease;
}
.load-progress.active { opacity: 1; }
.load-progress::before {
  content: ""; position: absolute; inset: 0; background: var(--green);
  animation: load-progress 1.1s ease-in-out infinite;
}
@keyframes load-progress {
  0% { transform: translateX(-100%) scaleX(.35); }
  50% { transform: translateX(25%) scaleX(.55); }
  100% { transform: translateX(100%) scaleX(.35); }
}
@media (prefers-reduced-motion: reduce) {
  .load-progress::before { animation: none; transform: scaleX(.4); }
}
</style>
