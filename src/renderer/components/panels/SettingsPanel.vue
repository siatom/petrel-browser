<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { act, settingsView, state } from '../../store/browser';
import type { SettingsSection } from '../../store/browser';
import DownloadSettings from './DownloadSettings.vue';
import EngineSettings from './EngineSettings.vue';
import PerformanceSettings from './PerformanceSettings.vue';
import SecuritySettings from './SecuritySettings.vue';
import PageWidthToggle from '../PageWidthToggle.vue';
import { bridge } from '../../api/bridge';
import type { BookmarkBarMode, TabBarPosition, ThemeMode, UiFontSize } from '../../api/bridge';
import { LANGUAGES, language, t } from '../../i18n';

import AISettingsTabs from './AISettingsTabs.vue';
const AboutSettings = defineAsyncComponent(() => import('./AboutSettings.vue'));
const TranslationSettings = defineAsyncComponent(() => import('./TranslationSettings.vue'));

const panelOpen = computed(() => state.panel === 'settings');
type CategoryId = SettingsSection;
const categories = computed<{ id: CategoryId; label: string }[]>(() => [
  { id: 'appearance', label: t('settings.category.appearance') },
  { id: 'font', label: t('settings.category.font') },
  { id: 'security', label: t('settings.category.security') },
  { id: 'performance', label: t('settings.category.performance') },
  { id: 'ai', label: t('settings.category.ai') },
  { id: 'translation', label: t('settings.category.translation') },
  { id: 'engines', label: t('settings.category.engines') },
  { id: 'adblock', label: t('settings.category.adblock') },
  { id: 'downloads', label: t('settings.category.downloads') },
  { id: 'defaultBrowser', label: t('settings.category.defaultBrowser') },
  { id: 'about', label: t('settings.category.about') },
]);
const activeCategory = computed<CategoryId>({
  get: () => settingsView.section,
  set: value => { settingsView.section = value; },
});
// 设置页的 AI 分类与 petrel://ai 共用 AISettingsTabs（模型 / 智能体 / 隐私与权限 / 审计日志 四个页签），
// 仅在首次进入该分类后挂载，避免不必要的读取。
const aiVisited = ref(false);
const translationVisited = ref(false);
// 每个分类页右上角共享同一个「恢复默认」图标按钮（位于关闭按钮左侧）：直接处理内置分类，
// 其余分类通过递增重置令牌通知对应子组件执行默认值恢复（子组件仅在自身激活时响应）。
const resetTokens = reactive<Record<CategoryId, number>>({
  appearance: 0, font: 0, security: 0, performance: 0, ai: 0, translation: 0,
  engines: 0, adblock: 0, downloads: 0, defaultBrowser: 0, about: 0,
});
// AI 分类内四个页签共用同一分区，恢复默认按当前页签生效；审计日志页没有默认项可恢复。
type AiTab = 'model' | 'agent' | 'security' | 'audit';
const aiTab = ref<AiTab>('model');
const canReset = computed(() => activeCategory.value !== 'defaultBrowser'
  && !(activeCategory.value === 'ai' && aiTab.value === 'audit'));
function bumpReset(category: CategoryId): void {
  resetTokens[category] += 1;
}
function resetAppearance(): void {
  act('theme-set', 'system');
  act('language-set', 'system');
  act('bookmark-bar-mode', 'home');
  act('ui-set', { tabBarPosition: 'top' });
}
function resetFont(): void {
  closeFontDropdown();
  fontDraft.value = { standard: '', serif: '', sansSerif: '', monospace: '', math: '', ui: '' };
  act('font-set', { size: 16, standard: '', serif: '', sansSerif: '', monospace: '', math: '' });
  act('ui-set', { font: '', size: 'standard' });
}
function resetAdblock(): void {
  customDraft.value = '';
  act('adblock-toggle', true);
  for (const rule of state.adblock.rules) {
    if (!rule.enabled) act('adblock-rule-toggle', { id: rule.id, enabled: true });
  }
  if (state.adblock.customUrls.length) act('adblock-custom-urls', '');
}
function resetActiveCategory(): void {
  if (!canReset.value) return;
  const category = activeCategory.value;
  if (category === 'appearance') resetAppearance();
  else if (category === 'font') resetFont();
  else if (category === 'adblock') resetAdblock();
  else if (category !== 'defaultBrowser') bumpReset(category);
}
function onAiTabChange(tab: AiTab): void {
  aiTab.value = tab;
}
watch(() => [panelOpen.value, activeCategory.value] as const, ([open, category]) => {
  if (!open) return;
  if (category === 'ai') aiVisited.value = true;
  if (category === 'translation') translationVisited.value = true;
}, { immediate: true });
const navRef = ref<HTMLElement | null>(null);
function selectCategory(id: CategoryId): void {
  activeCategory.value = id;
}
function onNavKeydown(event: KeyboardEvent): void {
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const items = categories.value;
  const index = items.findIndex(item => item.id === activeCategory.value);
  const next = items[(index + step + items.length) % items.length];
  selectCategory(next.id);
  void nextTick(() => navRef.value?.querySelector<HTMLButtonElement>('[data-category="' + next.id + '"]')?.focus());
}
const themeModes = computed<{ value: ThemeMode; label: string }[]>(() => [
  { value: 'system', label: t('settings.theme.system') },
  { value: 'light', label: t('settings.theme.light') },
  { value: 'dark', label: t('settings.theme.dark') },
]);
const barModes = computed<{ value: BookmarkBarMode; label: string }[]>(() => [
  { value: 'home', label: t('settings.bookmarkBar.home') },
  { value: 'always', label: t('settings.bookmarkBar.always') },
  { value: 'never', label: t('settings.bookmarkBar.never') },
]);
const tabBarPositions = computed<{ value: TabBarPosition; label: string }[]>(() => [
  { value: 'top', label: t('settings.tabBar.top') },
  { value: 'left', label: t('settings.tabBar.left') },
]);
const fontSizes = computed(() => [
  { value: 9, label: t('settings.font.size.xs') }, { value: 12, label: t('settings.font.size.sm') },
  { value: 16, label: t('settings.font.size.md') }, { value: 20, label: t('settings.font.size.lg') },
  { value: 24, label: t('settings.font.size.xl') },
]);
type FontFamilyKey = 'standard' | 'serif' | 'sansSerif' | 'monospace' | 'math';
type FontFieldKey = FontFamilyKey | 'ui';
const uiFontSizes = computed<{ value: UiFontSize; label: string }[]>(() => [
  { value: 'small', label: t('settings.uiFont.size.small') },
  { value: 'standard', label: t('settings.uiFont.size.standard') },
  { value: 'large', label: t('settings.uiFont.size.large') },
]);
function selectUiFontSize(size: UiFontSize): void {
  act('ui-set', { size });
}
// 除数学字体需展示数学符号外，各类字体使用相同样例文字以便直观对比字形差异。
const fontFamilies = computed<{ key: FontFamilyKey; label: string; placeholder: string; sample: string }[]>(() => {
  const sample = t('settings.font.sample.common');
  return [
    { key: 'standard', label: t('settings.font.standard'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Times New Roman' }), sample },
    { key: 'serif', label: t('settings.font.serif'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Times New Roman' }), sample },
    { key: 'sansSerif', label: t('settings.font.sansSerif'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Arial' }), sample },
    { key: 'monospace', label: t('settings.font.monospace'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Courier New' }), sample },
    { key: 'math', label: t('settings.font.math'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Latin Modern Math' }), sample: t('settings.font.sample.math') },
  ];
});
// 枚举失败时的兜底候选；正常情况由主进程读取系统 + 用户安装字体后替换。
const builtinFontOptions = [
  'Microsoft YaHei', 'Microsoft YaHei UI', 'SimSun', 'SimHei', 'KaiTi', 'FangSong', 'DengXian',
  'PingFang SC', 'Songti SC', 'Heiti SC', 'Kaiti SC', 'Noto Sans CJK SC', 'Noto Serif CJK SC',
  'Segoe UI', 'Arial', 'Helvetica Neue', 'Times New Roman', 'Georgia', 'Cambria', 'Calibri',
  'Verdana', 'Tahoma', 'Consolas', 'Courier New', 'Menlo', 'Monaco', 'DejaVu Sans', 'Liberation Serif',
  'Cambria Math', 'Latin Modern Math', 'STIX Two Math', 'XITS Math', 'Noto Sans Math', 'DejaVu Math TeX Gyre',
];
const fontOptions = ref<string[]>(builtinFontOptions);
let fontsLoaded = false;
async function loadSystemFonts(): Promise<void> {
  if (fontsLoaded) return;
  fontsLoaded = true;
  try {
    const { fonts } = await bridge.listFonts();
    if (!Array.isArray(fonts) || !fonts.length) return;
    fontOptions.value = [...new Set([...builtinFontOptions, ...fonts])]
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
    if (fontDropdown.value) {
      fontActiveIndex.value = fontOptions.value.indexOf(fontDraft.value[fontDropdown.value.key].trim());
      void nextTick(centerFontOption);
    }
  } catch {
    // 枚举不可用时保留内置候选
  }
}
// 与主进程 font-settings.js 中 Chromium 的默认字体族保持一致，预览未配置时展示网页的真实默认效果。
const fontFallbacks: Record<FontFamilyKey, string> = {
  standard: '"Times New Roman", serif',
  serif: '"Times New Roman", serif',
  sansSerif: 'Arial, sans-serif',
  monospace: '"Courier New", monospace',
  math: '"Latin Modern Math", "Cambria Math", math',
};
const fontDraft = ref<Record<FontFieldKey, string>>({
  standard: state.font.standard, serif: state.font.serif, sansSerif: state.font.sansSerif,
  monospace: state.font.monospace, math: state.font.math,
  ui: state.ui.font,
});
for (const family of fontFamilies.value) {
  watch(() => state.font[family.key], value => {
    fontDraft.value[family.key] = value;
  });
}
watch(() => state.ui.font, value => {
  fontDraft.value.ui = value;
});
function savedFontValue(key: FontFieldKey): string {
  return key === 'ui' ? state.ui.font : state.font[key];
}
function commitFontValue(key: FontFieldKey, value: string): void {
  if (value === savedFontValue(key)) return;
  if (key === 'ui') act('ui-set', { font: value });
  else act('font-set', { [key]: value });
}
// Tab 补全后立即失焦会触发 change，用它避免重复提交同一次补全。
let fontTabCompletion: { key: FontFieldKey; value: string } | null = null;
function previewFamily(key: FontFamilyKey): string {
  const value = fontDraft.value[key].trim();
  return value ? value + ', ' + fontFallbacks[key] : fontFallbacks[key];
}
const previewSlots = computed(() => fontFamilies.value.map(family => ({
  ...family,
  configured: fontDraft.value[family.key].trim(),
  css: previewFamily(family.key),
})));
function selectFontSize(size: number): void {
  act('font-set', { size });
}
// 输入时定位到第一个匹配的字体（前缀优先，包含兜底），列表仍全量展示。
function firstFontMatch(value: string): number {
  const query = value.trim().toLowerCase();
  if (!query) return -1;
  const options = fontOptions.value;
  for (let i = 0; i < options.length; i++) if (options[i].toLowerCase().startsWith(query)) return i;
  for (let i = 0; i < options.length; i++) if (options[i].toLowerCase().includes(query)) return i;
  return -1;
}
function updateFontDraft(key: FontFieldKey, event: Event): void {
  fontDraft.value[key] = (event.target as HTMLInputElement).value;
  if (fontDropdown.value?.key !== key) return;
  const match = firstFontMatch(fontDraft.value[key]);
  if (match < 0) return;
  fontActiveIndex.value = match;
  void nextTick(centerFontOption);
}
function commitFontFamily(key: FontFieldKey, event: Event): void {
  const value = (event.target as HTMLInputElement).value.trim();
  fontDraft.value[key] = value;
  if (fontTabCompletion?.key === key && fontTabCompletion.value === value) {
    fontTabCompletion = null;
    return;
  }
  commitFontValue(key, value);
}
function clearFontFamily(key: FontFieldKey): void {
  fontDraft.value[key] = '';
  closeFontDropdown();
  commitFontValue(key, '');
}
// 字体族下拉：选项始终全量展示，打开时把当前字体滚动到列表垂直中央。
const FONT_DROPDOWN_MAX_HEIGHT = 260;
type FontDropdownState = { key: FontFieldKey; left: number; width: number; maxHeight: number; top?: number; bottom?: number };
const fontDropdown = ref<FontDropdownState | null>(null);
const fontActiveIndex = ref(-1);
const fontDropdownRef = ref<HTMLElement | null>(null);
const fontDropdownValue = computed(() => fontDropdown.value ? fontDraft.value[fontDropdown.value.key].trim() : '');
const fontDropdownStyle = computed<Record<string, string>>(() => {
  const d = fontDropdown.value;
  if (!d) return {};
  return {
    left: d.left + 'px', width: d.width + 'px', 'max-height': d.maxHeight + 'px',
    ...(d.top === undefined ? { bottom: (d.bottom ?? 0) + 'px' } : { top: d.top + 'px' }),
  };
});
function centerFontOption(): void {
  const list = fontDropdownRef.value;
  if (!list) return;
  if (fontActiveIndex.value < 0) { list.scrollTop = 0; return; }
  const item = list.children[fontActiveIndex.value] as HTMLElement | undefined;
  if (!item) return;
  const listRect = list.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  list.scrollTop += itemRect.top - listRect.top - (listRect.height - itemRect.height) / 2;
}
function onFontOutsidePointer(event: PointerEvent): void {
  const target = event.target as Node | null;
  if (fontDropdownRef.value && target && fontDropdownRef.value.contains(target)) return;
  if (target instanceof Element && target.closest('.font-field-control')) return;
  closeFontDropdown();
}
function onFontScroll(event: Event): void {
  if (event.target === fontDropdownRef.value) return;
  closeFontDropdown();
}
function unbindFontDropdownEvents(): void {
  document.removeEventListener('pointerdown', onFontOutsidePointer, true);
  document.removeEventListener('scroll', onFontScroll, true);
  window.removeEventListener('resize', closeFontDropdown);
}
function openFontDropdown(key: FontFieldKey, input: HTMLInputElement): void {
  void loadSystemFonts();
  const rect = input.getBoundingClientRect();
  const below = window.innerHeight - rect.bottom - 8;
  const above = rect.top - 8;
  const up = below < 180 && above > below;
  fontDropdown.value = {
    key, left: rect.left, width: rect.width,
    maxHeight: Math.max(96, Math.min(FONT_DROPDOWN_MAX_HEIGHT, up ? above : below)),
    ...(up ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
  };
  fontActiveIndex.value = fontOptions.value.indexOf(fontDraft.value[key].trim());
  unbindFontDropdownEvents();
  document.addEventListener('pointerdown', onFontOutsidePointer, true);
  document.addEventListener('scroll', onFontScroll, true);
  window.addEventListener('resize', closeFontDropdown);
  void nextTick(centerFontOption);
}
function closeFontDropdown(): void {
  fontDropdown.value = null;
  fontActiveIndex.value = -1;
  unbindFontDropdownEvents();
}
function openFontFromEvent(key: FontFieldKey, event: Event): void {
  if (event.currentTarget instanceof HTMLInputElement) openFontDropdown(key, event.currentTarget);
}
function openFontFromButton(key: FontFieldKey, event: MouseEvent): void {
  const input = (event.currentTarget as HTMLElement).parentElement?.querySelector('input');
  if (input) openFontDropdown(key, input);
}
function selectFontOption(name: string): void {
  const key = fontDropdown.value?.key;
  if (!key) return;
  fontDraft.value[key] = name;
  commitFontValue(key, name);
  closeFontDropdown();
}
function onFontInputKeydown(key: FontFieldKey, event: KeyboardEvent): void {
  if (event.key === 'Escape') { closeFontDropdown(); return; }
  if (event.key === 'Tab') {
    const match = firstFontMatch(fontDraft.value[key]);
    if (match < 0) return;
    const name = fontOptions.value[match];
    const input = event.currentTarget;
    // 同步写入 DOM，保证随后失焦触发的 change 读到补全值而非部分输入。
    if (input instanceof HTMLInputElement) input.value = name;
    fontDraft.value[key] = name;
    fontTabCompletion = { key, value: name };
    commitFontValue(key, name);
    closeFontDropdown();
    return; // 不拦截 Tab，焦点按默认行为继续移动
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (fontDropdown.value?.key !== key) {
      openFontDropdown(key, event.currentTarget as HTMLInputElement);
      if (fontActiveIndex.value < 0) fontActiveIndex.value = 0;
    } else {
      const step = event.key === 'ArrowDown' ? 1 : -1;
      fontActiveIndex.value = (fontActiveIndex.value + step + fontOptions.value.length) % fontOptions.value.length;
    }
    void nextTick(centerFontOption);
    return;
  }
  if (event.key === 'Enter' && fontDropdown.value?.key === key && fontActiveIndex.value >= 0) {
    event.preventDefault();
    selectFontOption(fontOptions.value[fontActiveIndex.value]);
  }
}
watch(activeCategory, value => {
  closeFontDropdown();
  if (value === 'font') void loadSystemFonts();
}, { immediate: true });
onBeforeUnmount(closeFontDropdown);
const defaultBrowserBadge = computed(() => {
  const browser = state.defaultBrowser;
  if (!browser.ready) return t('settings.defaultBrowser.badge.checking');
  if (!browser.supported) return t('settings.defaultBrowser.badge.unsupported');
  return browser.isDefault ? t('settings.defaultBrowser.badge.isDefault') : t('settings.defaultBrowser.badge.notDefault');
});
const defaultBrowserDetail = computed(() => {
  const browser = state.defaultBrowser;
  if (!browser.ready) return t('settings.defaultBrowser.detail.checking');
  if (!browser.supported) return t('settings.defaultBrowser.detail.unsupported');
  if (browser.isDefault) return t('settings.defaultBrowser.detail.isDefault');
  if (browser.readonly) return t('settings.defaultBrowser.detail.readonly');
  if (browser.registered) return t('settings.defaultBrowser.detail.registered');
  return t('settings.defaultBrowser.detail.unregistered');
});
const customDraft = ref(state.adblock.customUrls.join('\n'));
const savedCustomText = computed(() => state.adblock.customUrls.join('\n'));
const normalizedCustomDraft = computed(() => customDraft.value.split(/\r?\n/).map(item => item.trim()).filter(Boolean).join('\n'));
const adblockStatus = computed(() => {
  if (!state.adblock.enabled) return t('settings.adblock.status.disabled');
  if (state.adblock.updating) return t('settings.adblock.status.updating');
  if (!state.adblock.updatedAt) return t('settings.adblock.status.never');
  const date = new Date(state.adblock.updatedAt);
  return t('settings.adblock.status.updated', {
    date: date.toLocaleString(language.value === 'zh-CN' ? 'zh-CN' : 'en-US', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }),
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
    <div class="page-shell settings-shell">
      <div class="downloads-heading">
        <h1>{{ t('settings.title') }}</h1>
        <div class="page-heading-actions">
          <PageWidthToggle />
          <button
            id="settings-reset"
            type="button"
            class="icon settings-reset"
            :title="canReset ? t('settings.resetDefault') : t('settings.resetUnavailable')"
            :aria-label="canReset ? t('settings.resetDefault') : t('settings.resetUnavailable')"
            :disabled="!canReset"
            @click="resetActiveCategory"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
              <path d="M3 3v5h5"/>
            </svg>
          </button>
          <button id="dismiss-settings" class="icon" :aria-label="t('settings.close')" @click="act('settings')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>
      <div class="settings-layout">
        <nav ref="navRef" class="settings-nav" role="tablist" :aria-label="t('settings.categories')" aria-orientation="vertical" @keydown="onNavKeydown">
          <button
            v-for="item in categories"
            :key="item.id"
            type="button"
            class="settings-nav-item"
            :class="{ active: activeCategory === item.id }"
            role="tab"
            :data-category="item.id"
            :aria-selected="activeCategory === item.id"
            :aria-controls="'settings-section-' + item.id"
            :tabindex="activeCategory === item.id ? 0 : -1"
            @click="selectCategory(item.id)"
          >
            <svg v-if="item.id === 'appearance'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/>
              <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/>
              <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/>
              <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/>
              <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>
            </svg>
            <svg v-else-if="item.id === 'font'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 7V4h16v3"/>
              <path d="M9 20h6"/>
              <path d="M12 4v16"/>
            </svg>
            <svg v-else-if="item.id === 'security'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>
              <path d="m9 12 2 2 4-4"/>
            </svg>
            <svg v-else-if="item.id === 'performance'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m12 14 4-4"/>
              <path d="M3.34 19a10 10 0 1 1 17.32 0"/>
            </svg>
            <svg v-else-if="item.id === 'ai'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
              <path d="M5 3v4"/><path d="M19 17v4"/><path d="M3 5h4"/><path d="M17 19h4"/>
            </svg>
            <svg v-else-if="item.id === 'translation'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m5 8 6 6"/>
              <path d="m4 14 6-6 2-3"/>
              <path d="M2 5h12"/>
              <path d="M7 2h1"/>
              <path d="m22 22-5-10-5 10"/>
              <path d="M14 18h6"/>
            </svg>
            <svg v-else-if="item.id === 'engines'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="8"/>
              <path d="m21 21-4.3-4.3"/>
            </svg>
            <svg v-else-if="item.id === 'adblock'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>
              <path d="m4.243 5.21 14.39 12.472"/>
            </svg>
            <svg v-else-if="item.id === 'downloads'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 15V3"/>
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <path d="m7 10 5 5 5-5"/>
            </svg>
            <svg v-else-if="item.id === 'about'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10"/>
              <path d="M12 16v-4"/>
              <path d="M12 8h.01"/>
            </svg>
            <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10"/>
              <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/>
              <path d="M2 12h20"/>
            </svg>
            <span>{{ item.label }}</span>
          </button>
        </nav>
        <div class="settings-content">
          <div v-show="activeCategory === 'appearance'" id="settings-section-appearance" class="settings-section" role="tabpanel" :aria-label="t('settings.category.appearance')">
            <div class="settings-card">
              <h2>{{ t('settings.theme.section') }}</h2>
              <p>{{ t('settings.theme.description') }}</p>
              <div class="settings-options" role="radiogroup" :aria-label="t('settings.theme.section')">
                <label v-for="mode in themeModes" :key="mode.value" class="settings-option">
                  <input type="radio" name="theme-mode" :value="mode.value" :checked="state.theme.mode === mode.value" @change="act('theme-set', mode.value)">{{ mode.label }}
                </label>
              </div>
              <p v-if="state.theme.message" class="settings-meta" role="status">{{ state.theme.message }}</p>
            </div>
            <div class="settings-card">
              <h2>{{ t('settings.language.section') }}</h2>
              <p>{{ t('settings.language.description') }}</p>
              <div class="settings-options" role="radiogroup" :aria-label="t('settings.language.label')">
                <label class="settings-option">
                  <input type="radio" name="language" value="system" :checked="state.languagePreference === 'system'" @change="act('language-set', 'system')">{{ t('settings.language.system') }}
                </label>
                <label v-for="item in LANGUAGES" :key="item.id" class="settings-option">
                  <input type="radio" name="language" :value="item.id" :checked="state.languagePreference === item.id" @change="act('language-set', item.id)">{{ item.label }}
                </label>
              </div>
              <p v-if="state.languageMessage" class="settings-meta" role="status">{{ state.languageMessage }}</p>
            </div>
            <div class="settings-card">
              <h2>{{ t('settings.tabBar.section') }}</h2>
              <p>{{ t('settings.tabBar.description') }}</p>
              <div class="settings-options" role="radiogroup" :aria-label="t('settings.tabBar.section')">
                <label v-for="option in tabBarPositions" :key="option.value" class="settings-option">
                  <input type="radio" name="tab-bar-position" :value="option.value" :checked="state.ui.tabBarPosition === option.value" @change="act('ui-set', { tabBarPosition: option.value })">{{ option.label }}
                </label>
              </div>
            </div>
            <div class="settings-card">
              <h2>{{ t('settings.bookmarkBar.section') }}</h2>
              <p>{{ t('settings.bookmarkBar.description') }}</p>
              <div class="settings-options" role="radiogroup" :aria-label="t('settings.bookmarkBar.section')">
                <label v-for="mode in barModes" :key="mode.value" class="settings-option">
                  <input type="radio" name="bookmark-bar-mode" :value="mode.value" :checked="state.bookmarkBarMode === mode.value" @change="act('bookmark-bar-mode', mode.value)">{{ mode.label }}
                </label>
              </div>
            </div>
          </div>
          <div v-show="activeCategory === 'font'" id="settings-section-font" class="settings-section" role="tabpanel" :aria-label="t('settings.category.font')">
            <div class="settings-card">
              <h2>{{ t('settings.font.section') }}</h2>
              <p>{{ t('settings.font.description') }}</p>
              <div class="font-size-row">
                <span class="font-row-label">{{ t('settings.font.size') }}</span>
                <div class="settings-options" role="radiogroup" :aria-label="t('settings.font.sizeLabel')">
                  <label v-for="size in fontSizes" :key="size.value" class="settings-option">
                    <input type="radio" name="font-size" :value="size.value" :checked="state.font.size === size.value" @change="selectFontSize(size.value)">
                    <span>{{ size.label }}</span>
                    <span class="font-size-px">{{ size.value }} px</span>
                  </label>
                </div>
              </div>
              <div class="font-preview" :aria-label="t('settings.font.preview')">
                <div class="font-preview-head">
                  <span>{{ t('settings.font.previewLabel') }}</span>
                  <span class="font-preview-size">{{ state.font.size }} px</span>
                </div>
                <div class="font-preview-list" :style="{ fontSize: state.font.size + 'px' }">
                  <div v-for="slot in previewSlots" :key="slot.key" class="font-preview-item">
                    <span class="font-preview-label">
                      <b>{{ slot.label }}</b>
                      <em :class="{ custom: slot.configured }">{{ slot.configured || t('settings.font.systemDefault') }}</em>
                    </span>
                    <span class="font-preview-sample" :style="{ fontFamily: slot.css }">{{ slot.sample }}</span>
                  </div>
                </div>
              </div>
              <div class="font-field-grid">
                <label v-for="family in fontFamilies" :key="family.key" class="font-field">
                  <span>{{ family.label }}</span>
                  <span class="font-field-control">
                    <input
                      type="text"
                      :value="fontDraft[family.key]"
                      :placeholder="family.placeholder"
                      :aria-label="family.label"
                      role="combobox"
                      aria-controls="font-family-dropdown"
                      :aria-expanded="fontDropdown?.key === family.key"
                      autocomplete="off"
                      spellcheck="false"
                      @input="updateFontDraft(family.key, $event)"
                      @change="commitFontFamily(family.key, $event)"
                      @focus="openFontFromEvent(family.key, $event)"
                      @click="openFontFromEvent(family.key, $event)"
                      @keydown="onFontInputKeydown(family.key, $event)"
                    >
                    <button
                      v-if="fontDraft[family.key]"
                      type="button"
                      class="font-field-clear"
                      :title="t('settings.font.reset')"
                      :aria-label="t('settings.font.reset')"
                      @click.prevent="clearFontFamily(family.key)"
                    >
                      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                        <path d="M3 3v5h5"/>
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="font-field-toggle"
                      :title="t('settings.font.choose')"
                      :aria-label="t('settings.font.choose')"
                      :aria-expanded="fontDropdown?.key === family.key"
                      @click.prevent="openFontFromButton(family.key, $event)"
                    >
                      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                    </button>
                  </span>
                </label>
              </div>
              <p v-if="state.font.message" class="settings-meta" role="status">{{ state.font.message }}</p>
            </div>
            <div class="settings-card">
              <h2>{{ t('settings.uiFont.section') }}</h2>
              <p>{{ t('settings.uiFont.description') }}</p>
              <div class="font-size-row">
                <span class="font-row-label">{{ t('settings.uiFont.size') }}</span>
                <div class="settings-options" role="radiogroup" :aria-label="t('settings.uiFont.size')">
                  <label v-for="size in uiFontSizes" :key="size.value" class="settings-option">
                    <input type="radio" name="ui-font-size" :value="size.value" :checked="state.ui.size === size.value" @change="selectUiFontSize(size.value)">
                    {{ size.label }}
                  </label>
                </div>
              </div>
              <label class="font-field ui-font-field">
                <span>{{ t('settings.uiFont.font') }}</span>
                <span class="font-field-control">
                  <input
                    type="text"
                    :value="fontDraft.ui"
                    :placeholder="t('settings.uiFont.fontPlaceholder')"
                    :aria-label="t('settings.uiFont.font')"
                    role="combobox"
                    aria-controls="font-family-dropdown"
                    :aria-expanded="fontDropdown?.key === 'ui'"
                    autocomplete="off"
                    spellcheck="false"
                    @input="updateFontDraft('ui', $event)"
                    @change="commitFontFamily('ui', $event)"
                    @focus="openFontFromEvent('ui', $event)"
                    @click="openFontFromEvent('ui', $event)"
                    @keydown="onFontInputKeydown('ui', $event)"
                  >
                  <button
                    v-if="fontDraft.ui"
                    type="button"
                    class="font-field-clear"
                    :title="t('settings.font.reset')"
                    :aria-label="t('settings.font.reset')"
                    @click.prevent="clearFontFamily('ui')"
                  >
                    <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                      <path d="M3 3v5h5"/>
                    </svg>
                  </button>
                  <button
                    type="button"
                    class="font-field-toggle"
                    :title="t('settings.font.choose')"
                    :aria-label="t('settings.font.choose')"
                    :aria-expanded="fontDropdown?.key === 'ui'"
                    @click.prevent="openFontFromButton('ui', $event)"
                  >
                    <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                  </button>
                </span>
              </label>
              <p v-if="state.ui.message" class="settings-meta" role="status">{{ state.ui.message }}</p>
            </div>
          </div>
          <SecuritySettings v-show="activeCategory === 'security'" :active="panelOpen && activeCategory === 'security'" :reset-token="resetTokens.security" />
          <PerformanceSettings v-show="activeCategory === 'performance'" :active="panelOpen && activeCategory === 'performance'" :reset-token="resetTokens.performance" />
          <div v-show="activeCategory === 'ai'" id="settings-section-ai" class="settings-section" role="tabpanel" :aria-label="t('settings.category.ai')">
            <AISettingsTabs v-if="aiVisited" :active="panelOpen && activeCategory === 'ai'" id-prefix="settings-ai-" :reset-token="resetTokens.ai" @tab-change="onAiTabChange" />
          </div>
          <div v-show="activeCategory === 'translation'" id="settings-section-translation" class="settings-section" role="tabpanel" :aria-label="t('settings.category.translation')">
            <TranslationSettings v-if="translationVisited" :active="panelOpen && activeCategory === 'translation'" id-prefix="settings-translation-" :reset-token="resetTokens.translation" />
          </div>
          <div v-show="activeCategory === 'engines'" id="settings-section-engines" class="settings-section" role="tabpanel" :aria-label="t('settings.category.engines')">
            <EngineSettings id-prefix="settings-engine-" :show-reset="false" :reset-token="resetTokens.engines" />
          </div>
          <div v-show="activeCategory === 'adblock'" id="settings-section-adblock" class="settings-section" role="tabpanel" :aria-label="t('settings.category.adblock')">
            <div class="settings-card">
              <h2>{{ t('settings.adblock.section') }}</h2>
              <p>{{ t('settings.adblock.description') }}</p>
              <label class="adblock-enable">
                <input type="checkbox" :checked="state.adblock.enabled" @change="toggleAdblock">
                <span class="adblock-enable-text">
                  <strong>{{ t('settings.adblock.enable') }}</strong>
                  <span>{{ t('settings.adblock.enableHint') }}</span>
                </span>
              </label>
              <div class="adblock-rules" :class="{ 'is-disabled': !state.adblock.enabled }">
                <div class="adblock-section-head">
                  <div>
                    <h3>{{ t('settings.adblock.rules') }}</h3>
                    <span class="adblock-updated">{{ adblockStatus }}</span>
                  </div>
                  <button
                    type="button"
                    class="icon adblock-refresh"
                    :class="{ updating: state.adblock.updating }"
                    :title="t('settings.adblock.updateNow')"
                    :aria-label="t('settings.adblock.updateNow')"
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
                <div class="settings-options" role="group" :aria-label="t('settings.adblock.builtinLabel')">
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
                  <label for="adblock-custom-urls">{{ t('settings.adblock.customLabel') }}</label>
                  <div class="adblock-custom-row">
                    <textarea
                      id="adblock-custom-urls"
                      v-model="customDraft"
                      rows="3"
                      :placeholder="t('settings.adblock.customPlaceholder')"
                      spellcheck="false"
                      :disabled="!state.adblock.enabled"
                    ></textarea>
                    <button
                      type="button"
                      class="icon adblock-apply"
                      :title="t('settings.adblock.applyCustom')"
                      :aria-label="t('settings.adblock.applyCustom')"
                      :disabled="!state.adblock.enabled || normalizedCustomDraft === savedCustomText"
                      @click="applyCustomUrls"
                    >
                      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <circle cx="12" cy="12" r="10"/>
                        <path d="m9 12 2 2 4-4"/>
                      </svg>
                    </button>
                  </div>
                  <p class="adblock-hint">{{ t('settings.adblock.customHint') }}</p>
                </div>
              </div>
              <p v-if="state.adblock.message" class="settings-meta adblock-message" role="status">{{ state.adblock.message }}</p>
            </div>
          </div>
          <DownloadSettings v-show="activeCategory === 'downloads'" :active="activeCategory === 'downloads'" :reset-token="resetTokens.downloads" />
          <div v-show="activeCategory === 'defaultBrowser'" id="settings-section-defaultBrowser" class="settings-section" role="tabpanel" :aria-label="t('settings.category.defaultBrowser')">
            <div class="settings-card">
              <h2>{{ t('settings.defaultBrowser.section') }}</h2>
              <p>{{ t('settings.defaultBrowser.description') }}</p>
              <div
                class="default-browser-status"
                :class="{ 'is-default': state.defaultBrowser.ready && state.defaultBrowser.supported && state.defaultBrowser.isDefault }"
                role="status"
                aria-live="polite"
              >
                <span class="default-browser-badge">
                  <svg v-if="!state.defaultBrowser.ready" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
                  </svg>
                  <svg v-else-if="state.defaultBrowser.supported && state.defaultBrowser.isDefault" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M21.801 10A10 10 0 1 1 17 3.335"/>
                    <path d="m9 11 3 3L22 4"/>
                  </svg>
                  <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"/>
                    <path d="M12 16v-4"/>
                    <path d="M12 8h.01"/>
                  </svg>
                  <span>{{ defaultBrowserBadge }}</span>
                </span>
                <p>{{ defaultBrowserDetail }}</p>
                <p v-if="state.defaultBrowser.ready && state.defaultBrowser.supported && !state.defaultBrowser.isDefault && !state.defaultBrowser.readonly && state.defaultBrowser.registered" class="default-browser-registered">
                  {{ t('settings.defaultBrowser.registeredNote') }}
                </p>
                <button
                  v-if="state.defaultBrowser.ready && state.defaultBrowser.supported && !state.defaultBrowser.isDefault && !state.defaultBrowser.readonly"
                  class="settings-link"
                  @click="act('default-browser-set')"
                >{{ t('settings.defaultBrowser.setDefault') }}</button>
              </div>
              <p v-if="state.defaultBrowser.message" class="settings-meta" role="status">{{ state.defaultBrowser.message }}</p>
            </div>
          </div>
          <div v-show="activeCategory === 'about'" id="settings-section-about" class="settings-section" role="tabpanel" :aria-label="t('settings.category.about')">
            <AboutSettings :reset-token="resetTokens.about" />
          </div>
        </div>
      </div>
    </div>
    <Teleport to="body">
      <div
        v-if="fontDropdown"
        id="font-family-dropdown"
        ref="fontDropdownRef"
        class="font-dropdown"
        :style="fontDropdownStyle"
        role="listbox"
        :aria-label="t('settings.font.choose')"
      >
        <button
          v-for="(name, index) in fontOptions"
          :key="name"
          type="button"
          class="font-dropdown-option"
          :class="{ active: index === fontActiveIndex, selected: name === fontDropdownValue }"
          role="option"
          :aria-selected="name === fontDropdownValue"
          @pointerenter="fontActiveIndex = index"
          @click="selectFontOption(name)"
        >
          <span>{{ name }}</span>
          <svg v-if="name === fontDropdownValue" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
        </button>
      </div>
    </Teleport>
  </section>
</template>
