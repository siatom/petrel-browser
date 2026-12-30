<script setup lang="ts">
import { computed, ref, watch } from 'vue';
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
const customDraft = ref(state.adblock.customUrls.join('\n'));
const savedCustomText = computed(() => state.adblock.customUrls.join('\n'));
const normalizedCustomDraft = computed(() => customDraft.value.split(/\r?\n/).map(item => item.trim()).filter(Boolean).join('\n'));
const adblockStatus = computed(() => {
  if (!state.adblock.enabled) return '广告过滤已关闭。';
  if (state.adblock.updating) return '正在更新规则…';
  if (!state.adblock.updatedAt) return '尚未更新规则。';
  const date = new Date(state.adblock.updatedAt);
  return '规则更新于 ' + date.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
});
watch(() => state.adblock.customUrls.join('\n'), value => {
  customDraft.value = value;
});
function toggleAdblock(event: Event): void {
  act('adblock-toggle', (event.target as HTMLInputElement).checked);
}
function toggleAdblockRule(id: string, event: Event): void {
  act('adblock-rule-toggle', { id, enabled: (event.target as HTMLInputElement).checked });
}
function applyCustomUrls(): void {
  act('adblock-custom-urls', customDraft.value);
}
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
      <h2>广告过滤</h2>
      <p>拦截网页中的广告请求并隐藏广告元素。规则缓存保存在本地，每 7 天自动更新。</p>
      <label class="adblock-enable">
        <input type="checkbox" :checked="state.adblock.enabled" @change="toggleAdblock">
        <span class="adblock-enable-text">
          <strong>启用广告过滤</strong>
          <span>关闭后所有网页不再拦截广告请求</span>
        </span>
      </label>
      <div class="adblock-rules" :class="{ 'is-disabled': !state.adblock.enabled }">
        <div class="adblock-section-head">
          <div>
            <h3>过滤规则</h3>
            <span class="adblock-updated">{{ adblockStatus }}</span>
          </div>
          <button
            type="button"
            class="icon adblock-refresh"
            :class="{ updating: state.adblock.updating }"
            title="立即更新过滤规则"
            aria-label="立即更新过滤规则"
            :disabled="!state.adblock.enabled || state.adblock.updating"
            @click="act('adblock-update')"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
              <path d="M3 3v5h5"/>
              <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/>
              <path d="M16 16h5v5"/>
            </svg>
          </button>
        </div>
        <div class="settings-options" role="group" aria-label="内置过滤规则">
          <label v-for="rule in state.adblock.rules" :key="rule.id" class="settings-option" :title="rule.description">
            <input
              type="checkbox"
              :checked="rule.enabled"
              :disabled="!state.adblock.enabled"
              @change="toggleAdblockRule(rule.id, $event)"
            >
            {{ rule.name }}
          </label>
        </div>
        <div class="adblock-custom">
          <label for="adblock-custom-urls">自定义规则列表</label>
          <div class="adblock-custom-row">
            <textarea
              id="adblock-custom-urls"
              v-model="customDraft"
              rows="3"
              placeholder="每行一个规则列表地址（http:// 或 https://）"
              spellcheck="false"
              :disabled="!state.adblock.enabled"
            ></textarea>
            <button
              type="button"
              class="icon adblock-apply"
              title="应用自定义规则"
              aria-label="应用自定义规则"
              :disabled="!state.adblock.enabled || normalizedCustomDraft === savedCustomText"
              @click="applyCustomUrls"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="10"/>
                <path d="m9 12 2 2 4-4"/>
              </svg>
            </button>
          </div>
          <p class="adblock-hint">每行一个地址，最多 20 个；保存后立即按所选规则重新生成过滤引擎。</p>
        </div>
      </div>
      <p v-if="state.adblock.message" class="settings-meta adblock-message" role="status">{{ state.adblock.message }}</p>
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
