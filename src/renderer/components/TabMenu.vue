<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type { TabBarPosition, TabMenuState } from '../api/bridge';
import iconsAtlas from '../../../assets/menu/icons.png';
import { formatShortcut } from '../utils/platform';
import { t } from '../i18n';
import { applyWindowAppearance } from '../bootstrap';

const iconNames = 'key-round bookmark download history panel-top pin house external-link link image play pause volume-x volume-2 repeat undo-2 redo-2 scissors copy clipboard text-cursor-input search arrow-left arrow-right rotate-cw folder ghost maximize code expand code-xml x copy-x panel-left-close panel-right-close settings-2 sparkles languages send'.split(' ');

const state = reactive<TabMenuState>({
  tabBarPosition: 'top',
  hasTab: false,
  canRestore: false,
  canReload: false,
  muted: false,
  sleeping: false,
  canMute: false,
  canSleep: false,
  canCloseOthers: false,
  canCloseLeft: false,
  canCloseRight: false,
  dark: false,
});

const positionOptions: { value: TabBarPosition; labelKey: string }[] = [
  { value: 'top', labelKey: 'tabbar.position.top' },
  { value: 'left', labelKey: 'tabbar.position.left' },
];

const menuRef = ref<HTMLElement>();

function act(action: string, value?: unknown): void {
  window.tabMenu.act(action, value);
}

function run(id: string): void {
  act('run', id);
}

function selectPosition(position: TabBarPosition): void {
  act('position', position);
}

function iconStyle(name: string): Record<string, string> {
  const index = Math.max(0, iconNames.indexOf(name));
  return {
    backgroundImage: 'url(' + iconsAtlas + ')',
    backgroundSize: iconNames.length * 16 + 'px 32px',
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
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.tab-menu button:not(:disabled)'));
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let next = 0;
  if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % buttons.length;
  else if (event.key === 'ArrowUp') next = index < 0 ? buttons.length - 1 : (index + buttons.length - 1) % buttons.length;
  else if (event.key === 'End') next = buttons.length - 1;
  buttons[next].focus();
}

window.tabMenu.onState(next => {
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
    <div ref="menuRef" class="tab-menu" role="menu" :aria-label="t('tabbar.menu')">
      <button class="menu-item" type="button" role="menuitem" @click="run('new')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('panel-top')"></span>
        <span class="menu-label">{{ t('tabs.newTab') }}</span>
        <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['new-tab'], 'Ctrl+T') }}</span>
      </button>
      <button class="menu-item" type="button" role="menuitem" @click="run('private')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('ghost')"></span>
        <span class="menu-label">{{ t('tabs.incognito') }}</span>
        <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['new-private-tab'], 'Ctrl+Shift+N') }}</span>
      </button>
      <button class="menu-item" type="button" role="menuitem" :disabled="!state.canRestore" @click="run('restore')">
        <span class="menu-icon" aria-hidden="true" :style="iconStyle('undo-2')"></span>
        <span class="menu-label">{{ t('tabs.restore') }}</span>
        <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['restore-tab'], 'Ctrl+Shift+T') }}</span>
      </button>
      <template v-if="state.hasTab">
        <div class="menu-separator" role="separator"></div>
        <button class="menu-item" type="button" role="menuitem" :disabled="!state.canReload" @click="run('reload')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('rotate-cw')"></span>
          <span class="menu-label">{{ t('tabs.reload') }}</span>
          <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['reload'], 'Ctrl+R') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" @click="run('duplicate')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('copy')"></span>
          <span class="menu-label">{{ t('tabs.duplicate') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" :disabled="!state.canMute" @click="run('mute')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle(state.muted ? 'volume-2' : 'volume-x')"></span>
          <span class="menu-label">{{ state.muted ? t('tabs.unmute') : t('tabs.mute') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" :disabled="!state.canSleep" @click="run('sleep')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle(state.sleeping ? 'play' : 'pause')"></span>
          <span class="menu-label">{{ state.sleeping ? t('tabs.wake') : t('tabs.sleep') }}</span>
        </button>
        <div class="menu-separator" role="separator"></div>
        <button class="menu-item" type="button" role="menuitem" @click="run('close')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('x')"></span>
          <span class="menu-label">{{ t('tabs.close') }}</span>
          <span class="menu-shortcut">{{ formatShortcut(state.shortcuts?.['close-tab'], 'Ctrl+W') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" :disabled="!state.canCloseOthers" @click="run('close-others')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('copy-x')"></span>
          <span class="menu-label">{{ t('tabs.closeOthers') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" :disabled="!state.canCloseLeft" @click="run('close-left')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('panel-left-close')"></span>
          <span class="menu-label">{{ t('tabs.closeLeft') }}</span>
        </button>
        <button class="menu-item" type="button" role="menuitem" :disabled="!state.canCloseRight" @click="run('close-right')">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('panel-right-close')"></span>
          <span class="menu-label">{{ t('tabs.closeRight') }}</span>
        </button>
      </template>
      <div class="menu-separator" role="separator"></div>
      <div class="position-row">
        <div class="position-label">
          <span class="menu-icon" aria-hidden="true" :style="iconStyle('panel-top')"></span>
          <span>{{ t('tabbar.position') }}</span>
        </div>
        <div class="position-options" role="radiogroup" :aria-label="t('tabbar.position')">
          <button
            v-for="option in positionOptions"
            :key="option.value"
            type="button"
            class="position-button"
            :class="{ 'is-active': state.tabBarPosition === option.value }"
            role="radio"
            :aria-checked="state.tabBarPosition === option.value"
            @click="selectPosition(option.value)"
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
.tab-menu {
  width: 280px; padding: 5px; border: 1px solid var(--line); border-radius: 10px;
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
.position-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; height: 40px; padding: 0 5px 0 10px; }
.position-label { display: flex; align-items: center; gap: 10px; min-width: 0; white-space: nowrap; }
.position-options { display: flex; align-items: center; gap: 3px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); }
.position-button {
  height: 26px; padding: 0 10px; border-radius: 6px; color: var(--muted);
  font-size: calc(12px * var(--ui-font-scale, 1)); transition: background .15s ease, color .15s ease;
}
.position-button:not(.is-active):hover { background: var(--hover); color: var(--text); }
.position-button.is-active { background: color-mix(in srgb, var(--green) 20%, var(--input)); color: var(--green); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--green) 55%, transparent); font-weight: 600; }
.position-button:focus-visible { outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) { .position-button { transition: none; } }
</style>
