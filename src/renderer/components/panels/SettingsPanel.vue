<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { act, settingsView, state } from '../../store/browser';
import type { SettingsSection } from '../../store/browser';
import DownloadSettings from './DownloadSettings.vue';
import type { BookmarkBarMode, ThemeMode } from '../../api/bridge';
import { LANGUAGES, language, t } from '../../i18n';

const panelOpen = computed(() => state.panel === 'settings');
const systemLanguageName = computed(() => LANGUAGES.find(item => item.id === state.systemLanguage)?.label ?? state.systemLanguage);
type CategoryId = SettingsSection;
const categories = computed<{ id: CategoryId; label: string }[]>(() => [
  { id: 'appearance', label: t('settings.category.appearance') },
  { id: 'font', label: t('settings.category.font') },
  { id: 'adblock', label: t('settings.category.adblock') },
  { id: 'downloads', label: t('settings.category.downloads') },
  { id: 'defaultBrowser', label: t('settings.category.defaultBrowser') },
]);
const activeCategory = computed<CategoryId>({
  get: () => settingsView.section,
  set: value => { settingsView.section = value; },
});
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
  { value: 'always', label: t('settings.bookmarkBar.always') },
  { value: 'home', label: t('settings.bookmarkBar.home') },
]);
const fontSizes = computed(() => [
  { value: 9, label: t('settings.font.size.xs') }, { value: 12, label: t('settings.font.size.sm') },
  { value: 16, label: t('settings.font.size.md') }, { value: 20, label: t('settings.font.size.lg') },
  { value: 24, label: t('settings.font.size.xl') },
]);
type FontFamilyKey = 'standard' | 'serif' | 'sansSerif' | 'monospace' | 'math';
const fontFamilies = computed<{ key: FontFamilyKey; label: string; placeholder: string; sample: string }[]>(() => [
  { key: 'standard', label: t('settings.font.standard'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Times New Roman' }), sample: t('settings.font.sample.standard') },
  { key: 'serif', label: t('settings.font.serif'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Times New Roman' }), sample: t('settings.font.sample.serif') },
  { key: 'sansSerif', label: t('settings.font.sansSerif'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Arial' }), sample: t('settings.font.sample.sansSerif') },
  { key: 'monospace', label: t('settings.font.monospace'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Courier New' }), sample: t('settings.font.sample.monospace') },
  { key: 'math', label: t('settings.font.math'), placeholder: t('settings.font.defaultPlaceholder', { name: 'Latin Modern Math' }), sample: t('settings.font.sample.math') },
]);
const fontOptions = [
  'Microsoft YaHei', 'Microsoft YaHei UI', 'SimSun', 'SimHei', 'KaiTi', 'FangSong', 'DengXian',
  'PingFang SC', 'Songti SC', 'Heiti SC', 'Kaiti SC', 'Noto Sans CJK SC', 'Noto Serif CJK SC',
  'Segoe UI', 'Arial', 'Helvetica Neue', 'Times New Roman', 'Georgia', 'Cambria', 'Calibri',
  'Verdana', 'Tahoma', 'Consolas', 'Courier New', 'Menlo', 'Monaco', 'DejaVu Sans', 'Liberation Serif',
  'Cambria Math', 'Latin Modern Math', 'STIX Two Math', 'XITS Math', 'Noto Sans Math', 'DejaVu Math TeX Gyre',
];
// 与主进程 font-settings.js 中 Chromium 的默认字体族保持一致，预览未配置时展示网页的真实默认效果。
const fontFallbacks: Record<FontFamilyKey, string> = {
  standard: '"Times New Roman", serif',
  serif: '"Times New Roman", serif',
  sansSerif: 'Arial, sans-serif',
  monospace: '"Courier New", monospace',
  math: '"Latin Modern Math", "Cambria Math", math',
};
const fontDraft = ref<Record<FontFamilyKey, string>>({
  standard: state.font.standard, serif: state.font.serif, sansSerif: state.font.sansSerif,
  monospace: state.font.monospace, math: state.font.math,
});
for (const family of fontFamilies.value) {
  watch(() => state.font[family.key], value => {
    fontDraft.value[family.key] = value;
  });
}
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
function updateFontDraft(key: FontFamilyKey, event: Event): void {
  fontDraft.value[key] = (event.target as HTMLInputElement).value;
}
function commitFontFamily(key: FontFamilyKey, event: Event): void {
  const value = (event.target as HTMLInputElement).value.trim();
  fontDraft.value[key] = value;
  if (value === state.font[key]) return;
  act('font-set', { [key]: value });
}
function clearFontFamily(key: FontFamilyKey): void {
  fontDraft.value[key] = '';
  if (!state.font[key]) return;
  act('font-set', { [key]: '' });
}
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
        <button id="dismiss-settings" class="icon" :aria-label="t('settings.close')" @click="act('settings')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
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
            <svg v-else-if="item.id === 'adblock'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>
              <path d="m4.243 5.21 14.39 12.472"/>
            </svg>
            <svg v-else-if="item.id === 'downloads'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 15V3"/>
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <path d="m7 10 5 5 5-5"/>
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
                  <input type="radio" name="language" value="system" :checked="state.languagePreference === 'system'" @change="act('language-set', 'system')">{{ t('settings.language.system', { language: systemLanguageName }) }}
                </label>
                <label v-for="item in LANGUAGES" :key="item.id" class="settings-option">
                  <input type="radio" name="language" :value="item.id" :checked="state.languagePreference === item.id" @change="act('language-set', item.id)">{{ item.label }}
                </label>
              </div>
              <p v-if="state.languageMessage" class="settings-meta" role="status">{{ state.languageMessage }}</p>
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
                      list="font-family-options"
                      :value="fontDraft[family.key]"
                      :placeholder="family.placeholder"
                      autocomplete="off"
                      spellcheck="false"
                      @input="updateFontDraft(family.key, $event)"
                      @change="commitFontFamily(family.key, $event)"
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
                  </span>
                </label>
              </div>
              <datalist id="font-family-options">
                <option v-for="name in fontOptions" :key="name" :value="name"></option>
              </datalist>
              <p v-if="state.font.message" class="settings-meta" role="status">{{ state.font.message }}</p>
            </div>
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
          <DownloadSettings v-show="activeCategory === 'downloads'" :active="activeCategory === 'downloads'" />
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
                <p v-if="state.defaultBrowser.ready && state.defaultBrowser.supported && !state.defaultBrowser.isDefault && state.defaultBrowser.registered" class="default-browser-registered">
                  {{ t('settings.defaultBrowser.registeredNote') }}
                </p>
                <button
                  v-if="state.defaultBrowser.ready && state.defaultBrowser.supported && !state.defaultBrowser.isDefault"
                  class="settings-link"
                  @click="act('default-browser-set')"
                >{{ t('settings.defaultBrowser.setDefault') }}</button>
              </div>
              <p v-if="state.defaultBrowser.message" class="settings-meta" role="status">{{ state.defaultBrowser.message }}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
