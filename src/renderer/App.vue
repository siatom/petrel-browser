<script setup lang="ts">
import { defineAsyncComponent, reactive, watch } from 'vue';
import { state } from './store/browser';
import TabBar from './components/TabBar.vue';
import Toolbar from './components/Toolbar.vue';
import PasswordOffer from './components/PasswordOffer.vue';
import BookmarkBar from './components/BookmarkBar.vue';
import FindBar from './components/FindBar.vue';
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

const opened = reactive<Record<string, boolean>>({});
watch(() => state.panel, name => {
  if (name) opened[name] = true;
}, { immediate: true });
</script>

<template>
  <header v-show="!state.pageControls.fullScreen">
    <TabBar />
    <Toolbar />
    <PasswordOffer />
    <BookmarkBar />
    <FindBar />
  </header>
  <main>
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
  </main>
</template>
