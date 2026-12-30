<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import type { BookmarkBarMode, ThemeMode } from '../../api/bridge';
import { shortcutLabel } from '../../utils/platform';

const panelOpen = computed(() => state.panel === 'settings');
const themeModes: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' },
];
const barModes: { value: BookmarkBarMode; label: string }[] = [
  { value: 'always', label: '始终显示' }, { value: 'home', label: '仅在空白页和开始页显示' },
];
</script>

<template>
  <section id="settings-panel" :hidden="!panelOpen">
    <div class="page-shell">
    <div class="downloads-heading">
      <h1>设置</h1>
      <button id="dismiss-settings" class="icon" aria-label="关闭设置面板" @click="act('settings')">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <div class="settings-card">
      <h2>外观主题</h2>
      <p>选择跟随系统、浅色或深色主题。</p>
      <div class="settings-options" role="radiogroup" aria-label="外观主题">
        <label v-for="mode in themeModes" :key="mode.value" class="settings-option">
          <input type="radio" name="theme-mode" :value="mode.value" :checked="state.theme.mode === mode.value" @change="act('theme-set', mode.value)">{{ mode.label }}
        </label>
      </div>
      <p v-if="state.theme.message" class="settings-meta" role="status">{{ state.theme.message }}</p>
    </div>
    <div class="settings-card">
      <h2>书签栏</h2>
      <p>控制书签栏在浏览器中的显示时机。</p>
      <div class="settings-options" role="radiogroup" aria-label="书签栏显示">
        <label v-for="mode in barModes" :key="mode.value" class="settings-option">
          <input type="radio" name="bookmark-bar-mode" :value="mode.value" :checked="state.bookmarkBarMode === mode.value" @change="act('bookmark-bar-mode', mode.value)">{{ mode.label }}
        </label>
      </div>
    </div>
    <div class="settings-card">
      <h2>默认浏览器</h2>
      <p v-if="!state.defaultBrowser.ready">正在检查默认浏览器状态。</p>
      <p v-else-if="!state.defaultBrowser.supported">当前系统不支持在应用内设置默认浏览器。</p>
      <p v-else-if="state.defaultBrowser.isDefault">Petrel 当前是系统默认浏览器。</p>
      <p v-else>在 Windows“默认应用”设置中将 Petrel 设为默认浏览器。</p>
      <button v-if="state.defaultBrowser.ready && state.defaultBrowser.supported && !state.defaultBrowser.isDefault" class="settings-link" @click="act('default-browser-set')">设为默认浏览器</button>
      <p v-if="state.defaultBrowser.message" class="settings-meta" role="status">{{ state.defaultBrowser.message }}</p>
    </div>
    <div class="settings-card">
      <h2>翻译</h2>
      <p>配置目标语言与译文配色。</p>
      <button class="settings-link" @click="act('translation')">打开翻译设置</button>
    </div>
    <div class="settings-card">
      <h2>AI</h2>
      <p>管理模型提供商、接口与 API Key，供翻译等 AI 功能使用。</p>
      <button class="settings-link" :title="'打开 AI 设置 (' + shortcutLabel('Ctrl+Shift+A') + ')'" aria-keyshortcuts="Control+Shift+A Meta+Shift+A" @click="act('ai')">打开 AI 设置</button>
    </div>
    </div>
  </section>
</template>
