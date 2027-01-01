<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { state } from './store/browser';
import TabBar from './components/TabBar.vue';
import Toolbar from './components/Toolbar.vue';
import PasswordOffer from './components/PasswordOffer.vue';
import BookmarkBar from './components/BookmarkBar.vue';
import HomePage from './components/HomePage.vue';
import ErrorPage from './components/ErrorPage.vue';

const TranslationPanel = defineAsyncComponent(() => import('./components/panels/TranslationPanel.vue'));
const AIPanel = defineAsyncComponent(() => import('./components/panels/AIPanel.vue'));
const DownloadsPanel = defineAsyncComponent(() => import('./components/panels/DownloadsPanel.vue'));
const BookmarksPanel = defineAsyncComponent(() => import('./components/panels/BookmarksPanel.vue'));
const PasswordsPanel = defineAsyncComponent(() => import('./components/panels/PasswordsPanel.vue'));
const HistoryPanel = defineAsyncComponent(() => import('./components/panels/HistoryPanel.vue'));
const SettingsPanel = defineAsyncComponent(() => import('./components/panels/SettingsPanel.vue'));
const EnginesPanel = defineAsyncComponent(() => import('./components/panels/EnginesPanel.vue'));
const AboutPanel = defineAsyncComponent(() => import('./components/panels/AboutPanel.vue'));
const AgentSidebar = defineAsyncComponent(() => import('./components/AgentSidebar.vue'));

const opened = reactive<Record<string, boolean>>({});
watch(() => state.panel, name => {
  if (name) opened[name] = true;
}, { immediate: true });
watch(() => state.agent?.open, open => {
  if (open) opened.agent = true;
}, { immediate: true });

// 侧栏宽度与主进程布局保持同样的钳制规则，避免窗口缩放时网页与侧栏错位。
const windowWidth = ref(window.innerWidth);
const onWindowResize = () => {
  windowWidth.value = window.innerWidth;
};
onMounted(() => window.addEventListener('resize', onWindowResize));
onBeforeUnmount(() => window.removeEventListener('resize', onWindowResize));

const agentOpen = computed(() => Boolean(state.agent?.open));
const agentWidth = computed(() => {
  const raw = Number(state.agent?.width) || 380;
  return Math.min(Math.max(raw, 280), Math.max(280, Math.min(680, windowWidth.value - 360)));
});
const agentPosition = computed<'left' | 'right'>(() => state.agent?.position === 'left' ? 'left' : 'right');
const verticalTabs = computed(() => state.ui.tabBarPosition === 'left');
const mainStyle = computed(() => {
  if (!agentOpen.value) return undefined;
  const pad = agentWidth.value + 'px';
  return agentPosition.value === 'left' ? { paddingLeft: pad } : { paddingRight: pad };
});
</script>

<template>
  <div id="browser-shell" :class="{ 'tab-bar-left': verticalTabs }">
    <TabBar v-show="!state.pageControls.fullScreen" />
    <div class="browser-workspace">
      <header v-show="!state.pageControls.fullScreen">
        <Toolbar />
        <PasswordOffer />
        <BookmarkBar />
      </header>
      <main :style="mainStyle">
        <TranslationPanel v-if="opened.translation" />
        <AIPanel v-if="opened.ai" />
        <HomePage />
        <ErrorPage />
        <DownloadsPanel v-if="opened.downloads" />
        <BookmarksPanel v-if="opened.bookmarks" />
        <PasswordsPanel v-if="opened.passwords" />
        <HistoryPanel v-if="opened.history" />
        <SettingsPanel v-if="opened.settings" />
        <EnginesPanel v-if="opened.engines" />
        <AboutPanel v-if="opened.about" />
        <AgentSidebar v-if="opened.agent" v-show="agentOpen" :width="agentWidth" :position="agentPosition" />
      </main>
    </div>
  </div>
</template>
