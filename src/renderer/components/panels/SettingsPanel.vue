<script setup lang="ts">
import { computed } from 'vue';
import { act, state } from '../../store/browser';
import type { BookmarkBarMode, ThemeMode } from '../../api/bridge';

const panelOpen = computed(() => state.panel === 'settings');
const themeModes: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' },
];
const barModes: { value: BookmarkBarMode; label: string }[] = [
  { value: 'always', label: '始终显示' }, { value: 'home', label: '仅在空白页和开始页显示' },
];
const fontSizes = [
  { value: 9, label: '极小' }, { value: 12, label: '小' }, { value: 16, label: '中' },
  { value: 20, label: '大' }, { value: 24, label: '特大' },
];
type FontFamilyKey = 'standard' | 'serif' | 'sansSerif' | 'monospace' | 'math';
const fontFamilies: { key: FontFamilyKey; label: string; placeholder: string }[] = [
  { key: 'standard', label: '标准字体', placeholder: '系统默认' },
  { key: 'serif', label: '衬线字体', placeholder: '系统默认' },
  { key: 'sansSerif', label: '无衬线字体', placeholder: '系统默认' },
  { key: 'monospace', label: '等宽字体', placeholder: '系统默认' },
  { key: 'math', label: '数学字体', placeholder: '系统默认' },
];
const fontOptions = [
  'Microsoft YaHei', 'Microsoft YaHei UI', 'SimSun', 'SimHei', 'KaiTi', 'FangSong', 'DengXian',
  'PingFang SC', 'Songti SC', 'Heiti SC', 'Kaiti SC', 'Noto Sans CJK SC', 'Noto Serif CJK SC',
  'Segoe UI', 'Arial', 'Helvetica Neue', 'Times New Roman', 'Georgia', 'Cambria', 'Calibri',
  'Verdana', 'Tahoma', 'Consolas', 'Courier New', 'Menlo', 'Monaco', 'DejaVu Sans', 'Liberation Serif',
  'Cambria Math', 'Latin Modern Math', 'STIX Two Math', 'XITS Math', 'Noto Sans Math', 'DejaVu Math TeX Gyre',
];
function selectFontSize(size: number): void {
  act('font-set', { size });
}
function updateFontFamily(key: FontFamilyKey, event: Event): void {
  act('font-set', { [key]: (event.target as HTMLInputElement).value });
}
const previewFamilies = computed<Record<FontFamilyKey, string>>(() => ({
  standard: state.font.standard || 'inherit',
  serif: state.font.serif || 'serif',
  sansSerif: state.font.sansSerif || 'sans-serif',
  monospace: state.font.monospace || 'monospace',
  math: state.font.math || 'math',
}));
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
      <h2>字体</h2>
      <p>设置网页内容的默认字号与字体，更改会应用到已打开的网页。</p>
      <div class="font-size-row">
        <span class="font-row-label">字号</span>
        <div class="settings-options" role="radiogroup" aria-label="网页字号">
          <label v-for="size in fontSizes" :key="size.value" class="settings-option">
            <input type="radio" name="font-size" :value="size.value" :checked="state.font.size === size.value" @change="selectFontSize(size.value)">{{ size.label }}
          </label>
        </div>
      </div>
      <div class="font-preview" aria-label="字体预览">
        <div class="font-preview-head">
          <span>预览</span>
          <span>{{ state.font.size }} px</span>
        </div>
        <p class="font-preview-sample" :style="{ fontFamily: previewFamilies.standard, fontSize: state.font.size + 'px' }">
          轻快浏览，自在探索。Petrel 网页字体预览 The quick brown fox jumps over the lazy dog. 0123456789
        </p>
        <div class="font-preview-row">
          <span :style="{ fontFamily: previewFamilies.serif }">衬线字体 Serif</span>
          <span :style="{ fontFamily: previewFamilies.sansSerif }">无衬线字体 Sans</span>
          <span :style="{ fontFamily: previewFamilies.monospace }">等宽字体 Mono 012345</span>
          <span :style="{ fontFamily: previewFamilies.math }">数学字体 E = mc² ∑ xᵢ</span>
        </div>
      </div>
      <div class="font-field-grid">
        <label v-for="family in fontFamilies" :key="family.key" class="font-field">
          <span>{{ family.label }}</span>
          <input
            type="text"
            list="font-family-options"
            :value="state.font[family.key]"
            :placeholder="family.placeholder"
            autocomplete="off"
            spellcheck="false"
            @change="updateFontFamily(family.key, $event)"
          >
        </label>
      </div>
      <datalist id="font-family-options">
        <option v-for="name in fontOptions" :key="name" :value="name"></option>
      </datalist>
      <p v-if="state.font.message" class="settings-meta" role="status">{{ state.font.message }}</p>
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
    </div>
  </section>
</template>
