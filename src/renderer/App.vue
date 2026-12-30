<script setup lang="ts">
import { state } from './store/browser';
import TabBar from './components/TabBar.vue';
import Toolbar from './components/Toolbar.vue';
import PasswordOffer from './components/PasswordOffer.vue';
import BookmarkBar from './components/BookmarkBar.vue';
import FindBar from './components/FindBar.vue';
import TranslationPanel from './components/panels/TranslationPanel.vue';
import AIPanel from './components/panels/AIPanel.vue';
import HomePage from './components/HomePage.vue';
import ErrorPage from './components/ErrorPage.vue';
import DownloadsPanel from './components/panels/DownloadsPanel.vue';
import BookmarksPanel from './components/panels/BookmarksPanel.vue';
import PasswordsPanel from './components/panels/PasswordsPanel.vue';
import HistoryPanel from './components/panels/HistoryPanel.vue';
import SettingsPanel from './components/panels/SettingsPanel.vue';
import EnginesPanel from './components/panels/EnginesPanel.vue';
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
    <TranslationPanel />
    <AIPanel />
    <HomePage />
    <ErrorPage />
    <DownloadsPanel />
    <BookmarksPanel />
    <PasswordsPanel />
    <HistoryPanel />
    <SettingsPanel />
    <EnginesPanel />
  </main>
</template>
