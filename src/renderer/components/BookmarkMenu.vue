<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type { BookmarkBarMode, BookmarkMenuState } from '../api/bridge';
import iconsAtlas from '../../../assets/menu/icons.png';
import bookmarkIconsAtlas from '../../../assets/menu/bookmarks.png';
import { formatShortcut } from '../utils/platform';
import { t } from '../i18n';
import { applyWindowAppearance } from '../bootstrap';

const iconNames = 'key-round bookmark download history panel-top pin house external-link link image play pause volume-x volume-2 repeat undo-2 redo-2 scissors copy clipboard text-cursor-input search arrow-left arrow-right rotate-cw folder ghost maximize code expand code-xml x copy-x panel-right-close settings-2 sparkles languages send'.split(' ');
const bookmarkIconNames = 'bookmark-plus folder-plus library pencil folder-input trash-2 toggle-left toggle-right file-pen-line'.split(' ');

const state = reactive<BookmarkMenuState>({
  bookmarkBarMode: 'home',
  hasItem: false,
  hasUrl: false,
  canAddCurrent: false,
  dark: false,
});

const barModes: { value: BookmarkBarMode; labelKey: string }[] = [
  { value: 'home', labelKey: 'bookmark.menu.barDisplay.home' },
  { value: 'always', labelKey: 'bookmark.menu.barDisplay.always' },
  { value: 'never', labelKey: 'bookmark.menu.barDisplay.never' },
];

const menuRef = ref<HTMLElement>();

function act(action: string, value?: unknown): void {
  window.bookmarkMenu.act(action, value);
}

function run(id: string): void {
  act('run', id);
}

function selectBarMode(mode: BookmarkBarMode): void {
  act('bar-mode', mode);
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
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.bookmark-menu button:not(:disabled)'));
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let next = 0;
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % buttons.length;
  else if (event.key === 'ArrowUp') next = index < 0 ? buttons.length - 1 : (index + buttons.length - 1) % buttons.length;
  else if (event.key === 'End') next = buttons.length - 1;
  buttons[next].focus();
}

window.bookmarkMenu.onState(next => {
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
  <div class="overlay" @mousedown.self="act('close')" @contextmenu.prevent>
    <div ref="menuRef" class="bookmark-menu" role="menu" :aria-label="t('bookmark.menu.title')">
      <button v-if="state.hasUrl" class="menu-item" type="button" role="menuitem" @click="run('open-new')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('external-link')"></span>
        <span class="menu-label">{{ t('bookmark.menu.openNew') }}</span>
      </button>
      <template v-if="state.hasUrl">
        <button class="menu-item" type="button" role="menuitem" @click="run('open-current')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('panel-top')"></span>
          <span class="menu-label">{{ t('bookmark.menu.openCurrent') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" @click="run('copy-url')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('link')"></span>
          <span class="menu-label">{{ t('bookmark.menu.copyUrl') }}</span>
        </button>
      </template>
      <template v-if="state.hasItem">
        <div class="menu-separator" role="separator"></div>
        <button class="menu-item" type="button" role="menuitem" @click="run('rename')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('pencil')"></span>
          <span class="menu-label">{{ t('bookmark.menu.rename') }}</span>
        </button>
        <button v-if="state.hasUrl" class="menu-item" type="button" role="menuitem" @click="run('edit')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('file-pen-line')"></span>
          <span class="menu-label">{{ t('bookmark.menu.edit') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" @click="run('move')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('folder-input')"></span>
          <span class="menu-label">{{ t('bookmark.menu.move') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" @click="run('delete')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('trash-2')"></span>
          <span class="menu-label">{{ t('bookmark.menu.delete') }}</span>
        </button>
      </template>
      <div v-if="state.hasItem" class="menu-separator" role="separator"></div>
      <button class="menu-item" type="button" role="menuitem" :disabled="!state.canAddCurrent" @click="run('add-current')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('bookmark-plus')"></span>
        <span class="menu-label">{{ t('bookmark.menu.addCurrent') }}</span>
      </button>
      <button class="menu-item" type="button" role="menuitem" @click="run('new-folder')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('folder-plus')"></span>
        <span class="menu-label">{{ t('bookmark.menu.newFolder') }}</span>
      </button>
      <div class="menu-separator" role="separator"></div>
      <button class="menu-item" type="button" role="menuitem" @click="run('manager')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('library')"></span>
        <span class="menu-label">{{ t('bookmark.menu.manager') }}</span>
        <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['bookmarks'], 'Ctrl+Shift+O') }}</span>
      </button>
      <div class="menu-separator" role="separator"></div>
      <div class="display-row">
        <div class="display-label">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('bookmark')"></span>
          <span>{{ t('bookmark.menu.barDisplay') }}</span>
        </div>
        <div class="display-options" role="radiogroup" :aria-label="t('bookmark.menu.barDisplay')">
          <button
            v-for="option in barModes"
            :key="option.value"
            type="button"
            class="display-button"
            :class="{ 'is-active': state.bookmarkBarMode === option.value }"
            role="radio"
            :aria-checked="state.bookmarkBarMode === option.value"
            @click="selectBarMode(option.value)"
          >{{ t(option.labelKey) }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
:global(#app) { height: 100%; }
.overlay { position: fixed; inset: 0; padding: 12px; }
.bookmark-menu {
  width: 320px; padding: 5px; border: 1px solid var(--line); border-radius: 10px;
  background: var(--surface); box-shadow: 0 10px 32px #00000026;
  font-size: calc(13px * var(--ui-font-scale, 1)); color: var(--text);
}
.menu-item {
  display: flex; align-items: center; gap: 10px; width: 100%; height: 34px;
  padding: 0 10px; border-radius: 6px; text-align: left;
}
.menu-item:not(:disabled):hover, .menu-item:not(:disabled):focus-visible { background: var(--hover); outline: none; }
.menu-icon { flex: none; width: 16px; height: 16px; background-repeat: no-repeat; }
.menu-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.menu-shortcut { flex: none; color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); letter-spacing: .01em; }
.menu-separator { height: 1px; margin: 5px 6px; background: var(--line); }
.display-row { display: flex; flex-direction: column; align-items: stretch; gap: 7px; padding: 6px 5px 6px 10px; }
.display-label { display: flex; align-items: center; gap: 10px; min-width: 0; white-space: nowrap; }
.display-options { display: flex; align-items: center; gap: 3px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); }
.display-button {
  flex: 1; min-width: 0; height: 28px; padding: 0 6px; border-radius: 6px; color: var(--muted);
  font-size: calc(12px * var(--ui-font-scale, 1)); text-align: center; white-space: nowrap;
  transition: background .15s ease, color .15s ease;
}
.display-button:not(.is-active):hover { background: var(--hover); color: var(--text); }
.display-button.is-active { background: color-mix(in srgb, var(--green) 20%, var(--input)); color: var(--green); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--green) 55%, transparent); font-weight: 600; }
.display-button:focus-visible { outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) { .display-button { transition: none; } }
</style>
