<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type { ThemeMode, ToolsMenuState } from '../api/bridge';
import iconsAtlas from '../../../assets/menu/icons.png';
import bookmarkIconsAtlas from '../../../assets/menu/bookmarks.png';
import { formatShortcut, isMac } from '../utils/platform';
import { t } from '../i18n';
import { applyWindowAppearance } from '../bootstrap';

interface MenuEntry {
  id: string;
  label: string;
  icon: string;
  shortcut: string;
}

const iconNames = 'key-round bookmark download history panel-top pin house external-link link image play pause volume-x volume-2 repeat undo-2 redo-2 scissors copy clipboard text-cursor-input search arrow-left arrow-right rotate-cw folder ghost maximize code expand code-xml x copy-x panel-left-close panel-right-close settings-2 sparkles languages send'.split(' ');
const bookmarkIconNames = 'bookmark-plus folder-plus library pencil folder-input trash-2 toggle-left toggle-right file-pen-line'.split(' ');

const entries = computed<MenuEntry[]>(() => [
  { id: 'passwords', label: t('toolsmenu.passwords'), icon: 'key-round', shortcut: formatShortcut(state.shortcuts?.['passwords'], 'Ctrl+Shift+P') },
  { id: 'bookmarks', label: t('toolsmenu.bookmarks'), icon: 'bookmark', shortcut: formatShortcut(state.shortcuts?.['bookmarks'], 'Ctrl+Shift+O') },
  { id: 'downloads', label: t('toolsmenu.downloads'), icon: 'download', shortcut: formatShortcut(state.shortcuts?.['downloads'], 'Ctrl+J') },
  { id: 'history', label: t('toolsmenu.history'), icon: 'history', shortcut: formatShortcut(state.shortcuts?.['history'], isMac ? 'Ctrl+Y' : 'Ctrl+H') },
  { id: 'clear-browsing-data', label: t('toolsmenu.clearData'), icon: 'trash-2', shortcut: formatShortcut(state.shortcuts?.['delete-data'], 'Ctrl+Shift+Delete') },
  { id: 'ai', label: t('toolsmenu.ai'), icon: 'sparkles', shortcut: formatShortcut(state.shortcuts?.['ai'], 'Ctrl+Shift+A') },
  { id: 'translation', label: t('toolsmenu.translation'), icon: 'languages', shortcut: formatShortcut(state.shortcuts?.['translation'], 'Ctrl+Shift+Y') },
  { id: 'engines', label: t('toolsmenu.engines'), icon: 'send', shortcut: formatShortcut(state.shortcuts?.['engines'], 'Ctrl+Shift+E') },
  { id: 'settings', label: t('toolsmenu.settings'), icon: 'settings-2', shortcut: formatShortcut(state.shortcuts?.['settings'], 'Ctrl+,') },
]);

const state = reactive<ToolsMenuState>({
  zoomFactor: 1,
  canZoomIn: false,
  canZoomOut: false,
  canResetZoom: false,
  fullScreen: false,
  devToolsOpen: false,
  canFind: false,
  canPrint: false,
  dark: false,
  themeMode: 'system',
});

const themeOptions: { value: ThemeMode; labelKey: string }[] = [
  { value: 'system', labelKey: 'settings.theme.system' },
  { value: 'light', labelKey: 'settings.theme.light' },
  { value: 'dark', labelKey: 'settings.theme.dark' },
];

const menuRef = ref<HTMLElement>();

const percent = computed(() => Math.round(state.zoomFactor * 100) + '%');
const fullscreenLabel = computed(() => state.fullScreen ? t('toolsmenu.exitFullscreen') : t('toolsmenu.fullscreen'));
const fullscreenTitle = computed(() => fullscreenLabel.value + ' (' + formatShortcut(state.shortcuts?.['fullscreen'], isMac ? '⌃⌘F' : 'F11') + ')');
const devToolsShortcut = computed(() => formatShortcut(state.shortcuts?.['devtools'], isMac ? '⌥⌘I' : 'F12'));

function act(action: string, value?: unknown): void {
  window.toolsMenu.act(action, value);
}

function run(id: string): void {
  act('run', id);
}

function iconStyle(name: string): Record<string, string> {
  const bookmark = bookmarkIconNames.includes(name);
  const names = bookmark ? bookmarkIconNames : iconNames;
  const index = Math.max(0, names.indexOf(name));
  return {
    backgroundImage: 'url(' + (bookmark ? bookmarkIconsAtlas : iconsAtlas) + ')',
    backgroundSize: names.length * 16 + 'px 32px',
    backgroundPosition: index * -16 + 'px ' + (state.dark ? -16 : 0) + 'px',
  };
}

function reportSize(): void {
  const height = menuRef.value?.offsetHeight;
  if (height) act('size', Math.ceil(height));
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    act('close');
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.tools-menu button:not(:disabled)'));
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let next = 0;
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % buttons.length;
  else if (event.key === 'ArrowUp') next = index < 0 ? buttons.length - 1 : (index + buttons.length - 1) % buttons.length;
  else if (event.key === 'End') next = buttons.length - 1;
  buttons[next].focus();
}

window.toolsMenu.onState(next => {
  applyWindowAppearance({ dark: next.dark, language: next.language, ui: next.ui });
  Object.assign(state, next);
  void nextTick(reportSize);
});

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div class="overlay" @mousedown.self="act('close')">
    <div
      ref="menuRef"
      class="tools-menu"
      role="menu"
      :aria-label="t('toolsmenu.label')"
    >
      <button
        v-for="entry in entries"
        :key="entry.id"
        class="menu-item"
        type="button"
        role="menuitem"
        @click="run(entry.id)"
      >
        <span class="menu-icon" aria-hidden="true" :style="iconStyle(entry.icon)"></span>
        <span class="menu-label">{{ entry.label }}</span>
        <span class="menu-shortcut">{{ entry.shortcut }}</span>
      </button>
      <div class="menu-separator" role="separator"></div>

      <div class="appearance-row">
        <div class="appearance-label">
          <svg class="appearance-glyph" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8Z"/>
            <circle class="dot" cx="13.5" cy="6.5" r="1"/>
            <circle class="dot" cx="17.5" cy="10.5" r="1"/>
            <circle class="dot" cx="6.5" cy="12.5" r="1"/>
            <circle class="dot" cx="8.5" cy="7.5" r="1"/>
          </svg>
          <span>{{ t('toolsmenu.appearance') }}</span>
        </div>
        <div class="appearance-options" role="radiogroup" :aria-label="t('toolsmenu.appearance')">
          <button
            v-for="option in themeOptions"
            :key="option.value"
            type="button"
            class="appearance-button"
            :class="{ 'is-active': state.themeMode === option.value }"
            role="radio"
            :aria-checked="state.themeMode === option.value"
            :title="t(option.labelKey)"
            :aria-label="t(option.labelKey)"
            @click="act('theme-set', option.value)"
          >
            <svg v-if="option.value === 'system'" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>
            <svg v-else-if="option.value === 'light'" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></svg>
            <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 13A8.5 8.5 0 0 1 11 3.5 8.5 8.5 0 1 0 20.5 13Z"/></svg>
          </button>
        </div>
      </div>

      <div class="zoom-row">
        <div class="zoom-label">
          <svg class="zoom-glyph" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/>
            <path d="m21 21-4.3-4.3M11 8v6M8 11h6"/>
          </svg>
          <span>{{ t('toolsmenu.zoom') }}</span>
        </div>
        <button
          class="zoom-button"
          type="button"
          :title="t('toolsmenu.zoomOutTitle', { shortcut: formatShortcut(state.shortcuts?.['zoom-out'], 'Ctrl+-') })"
          :aria-label="t('toolsmenu.zoomOut')"
          :disabled="!state.canZoomOut"
          @click="act('zoom-out')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>
        </button>
        <button
          class="zoom-value"
          type="button"
          :title="t('toolsmenu.resetZoomTitle', { shortcut: formatShortcut(state.shortcuts?.['zoom-reset'], 'Ctrl+0') })"
          :aria-label="t('toolsmenu.resetZoom')"
          :disabled="!state.canResetZoom"
          @click="act('zoom-reset')"
        >{{ percent }}</button>
        <button
          class="zoom-button"
          type="button"
          :title="t('toolsmenu.zoomInTitle', { shortcut: formatShortcut(state.shortcuts?.['zoom-in'], 'Ctrl++') })"
          :aria-label="t('toolsmenu.zoomIn')"
          :disabled="!state.canZoomIn"
          @click="act('zoom-in')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M12 5v14"/></svg>
        </button>
        <span class="zoom-divider" aria-hidden="true"></span>
        <button
          class="zoom-button fullscreen-button"
          type="button"
          :title="fullscreenTitle"
          :aria-label="fullscreenLabel"
          @click="run('fullscreen')"
        >
          <svg v-if="!state.fullScreen" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M8 3H5a2 2 0 0 0-2 2v3"/>
            <path d="M21 8V5a2 2 0 0 0-2-2h-3"/>
            <path d="M3 16v3a2 2 0 0 0 2 2h3"/>
            <path d="M16 21h3a2 2 0 0 0 2-2v-3"/>
          </svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true">
            <path d="M8 3v3a2 2 0 0 1-2 2H3"/>
            <path d="M21 8h-3a2 2 0 0 1-2-2V3"/>
            <path d="M3 16h3a2 2 0 0 1 2 2v3"/>
            <path d="M16 21v-3a2 2 0 0 1 2-2h3"/>
          </svg>
        </button>
      </div>

      <button class="menu-item" type="button" role="menuitem" @click="run('devtools')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('code-xml')"></span>
        <span class="menu-label">{{ state.devToolsOpen ? t('toolsmenu.devtoolsClose') : t('toolsmenu.devtools') }}</span>
        <span class="menu-shortcut">{{ devToolsShortcut }}</span>
      </button>
      <div class="menu-separator" role="separator"></div>
      <button class="menu-item" type="button" role="menuitem" :disabled="!state.canPrint" @click="run('print')">
        <span class="menu-icon menu-icon-svg" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>
            <path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/>
            <rect x="6" y="14" width="12" height="8" rx="1"/>
          </svg>
        </span>
        <span class="menu-label">{{ t('toolsmenu.print') }}</span>
        <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['print'], 'Ctrl+P') }}</span>
      </button>
      <button class="menu-item" type="button" role="menuitem" :disabled="!state.canFind" @click="run('find')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('search')"></span>
        <span class="menu-label">{{ t('toolsmenu.find') }}</span>
        <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['find'], 'Ctrl+F') }}</span>
      </button>
      <div class="menu-separator" role="separator"></div>
      <button class="menu-item" type="button" role="menuitem" @click="run('about')">
        <span class="menu-icon menu-icon-info" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>
        </span>
        <span class="menu-label">{{ t('toolsmenu.about') }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
:global(#app) { height: 100%; }
.overlay { position: fixed; inset: 0; padding: 12px; }
.tools-menu {
  width: 300px; padding: 5px; border: 1px solid var(--line); border-radius: 10px;
  background: var(--surface); box-shadow: 0 10px 32px #00000026;
  font-size: calc(13px * var(--ui-font-scale, 1)); color: var(--text);
}
.menu-item {
  display: flex; align-items: center; gap: 10px; width: 100%; height: 34px;
  padding: 0 10px; border-radius: 6px; text-align: left;
}
.menu-item:not(:disabled):hover, .menu-item:not(:disabled):focus-visible { background: var(--hover); outline: none; }
.menu-icon { flex: none; width: 16px; height: 16px; background-repeat: no-repeat; }
.menu-icon-info { display: grid; place-items: center; }
.menu-icon-info svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.menu-icon-svg { display: grid; place-items: center; }
.menu-icon-svg svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.menu-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.menu-shortcut { flex: none; color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); letter-spacing: .01em; }
.menu-separator { height: 1px; margin: 5px 6px; background: var(--line); }
.zoom-row { display: flex; align-items: center; height: 40px; padding: 0 4px 0 10px; gap: 1px; }
.zoom-label { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; white-space: nowrap; }
.zoom-glyph, .zoom-button svg {
  width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2;
  stroke-linecap: round; stroke-linejoin: round;
}
.zoom-glyph { flex: none; }
.zoom-button {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px; border-radius: 6px;
}
.zoom-value {
  flex: none; min-width: 46px; height: 28px; padding: 0 4px; border-radius: 6px;
  font-size: calc(12px * var(--ui-font-scale, 1)); font-variant-numeric: tabular-nums; text-align: center;
}
.zoom-button:not(:disabled):hover, .zoom-value:not(:disabled):hover { background: var(--hover); }
.zoom-button:not(:disabled):active, .zoom-value:not(:disabled):active { background: var(--pressed); }
.zoom-button:focus-visible, .zoom-value:focus-visible { outline-offset: -2px; }
.zoom-divider { flex: none; width: 1px; height: 18px; margin: 0 5px; background: var(--line); }
.appearance-row { display: flex; align-items: center; height: 40px; padding: 0 4px 0 10px; gap: 8px; }
.appearance-label { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; white-space: nowrap; }
.appearance-glyph { flex: none; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.appearance-glyph .dot { fill: currentColor; stroke: none; }
.appearance-options { display: flex; align-items: center; gap: 4px; padding: 3px; border: 1px solid var(--line); border-radius: 9px; background: var(--input); }
.appearance-button { display: grid; place-items: center; width: 32px; height: 30px; border-radius: 7px; color: var(--muted); transition: background .15s ease, color .15s ease; }
.appearance-button svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.appearance-button:not(.is-active):hover { background: var(--hover); color: var(--text); }
.appearance-button.is-active { background: color-mix(in srgb, var(--green) 20%, var(--input)); color: var(--green); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--green) 55%, transparent); }
.appearance-button.is-active:hover { background: color-mix(in srgb, var(--green) 28%, var(--input)); color: var(--green); }
.appearance-button:focus-visible { outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) { .appearance-button { transition: none; } }
</style>
