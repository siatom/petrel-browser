<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, reactive } from 'vue';
import type { UiAppearance } from '../api/bridge';
import { applyWindowAppearance } from '../bootstrap';
import { t } from '../i18n';

interface SelectionPopupState {
  text?: string;
  dark?: boolean;
  language?: string;
  ui?: Partial<UiAppearance>;
}

type SelectionAction = 'ask' | 'summarize' | 'explain' | 'translate';

declare global {
  interface Window {
    selectionPopup?: {
      onState(callback: (state: SelectionPopupState) => void): void;
      ready(): void;
      size(height: number): void;
      action(name: SelectionAction): void;
      close(): void;
    };
  }
}

const state = reactive<{ text: string }>({ text: '' });

function reportSize(): void {
  const height = document.documentElement.scrollHeight;
  if (Number.isFinite(height) && height > 0) window.selectionPopup?.size(height);
}

function run(action: SelectionAction): void {
  window.selectionPopup?.action(action);
}

function close(): void {
  window.selectionPopup?.close();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  close();
}

window.selectionPopup?.onState(next => {
  applyWindowAppearance({ dark: next?.dark, language: next?.language, ui: next?.ui });
  state.text = typeof next?.text === 'string' ? next.text : '';
  void nextTick(reportSize);
});

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  window.selectionPopup?.ready();
  void nextTick(reportSize);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div class="overlay">
    <div
      class="selection-bar"
      role="toolbar"
      :aria-label="t('agent.selection.ariaLabel')"
      :data-selection-length="state.text.length"
    >
      <button
        class="icon-button"
        type="button"
        data-action="ask"
        :title="t('agent.selection.ask')"
        :aria-label="t('agent.selection.ask')"
        @mousedown.prevent
        @click="run('ask')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 3 10.088 8.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
          <path d="M5 3v4M19 17v4M3 5h4M17 19h4"/>
        </svg>
      </button>
      <button
        class="icon-button"
        type="button"
        data-action="summarize"
        :title="t('agent.selection.summarize')"
        :aria-label="t('agent.selection.summarize')"
        @mousedown.prevent
        @click="run('summarize')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>
        </svg>
      </button>
      <button
        class="icon-button"
        type="button"
        data-action="explain"
        :title="t('agent.selection.explain')"
        :aria-label="t('agent.selection.explain')"
        @mousedown.prevent
        @click="run('explain')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/>
          <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>
        </svg>
      </button>
      <button
        class="icon-button"
        type="button"
        data-action="translate"
        :title="t('agent.selection.translate')"
        :aria-label="t('agent.selection.translate')"
        @mousedown.prevent
        @click="run('translate')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6"/>
        </svg>
      </button>
      <span class="divider" aria-hidden="true"></span>
      <button
        class="icon-button"
        type="button"
        data-action="close"
        :title="t('agent.selection.close')"
        :aria-label="t('agent.selection.close')"
        @mousedown.prevent
        @click="close"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6 6 12 12M18 6 6 18"/>
        </svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(html:root) { background: transparent; }
:global(#app) { height: 100%; }
.overlay { position: fixed; inset: 0; padding: 8px; display: flex; align-items: center; }
.selection-bar {
  display: flex; align-items: center; justify-content: center; gap: 2px;
  width: 100%; height: 36px; padding: 0 4px;
  border: 1px solid var(--line); border-radius: 10px;
  background: var(--surface); box-shadow: 0 10px 28px #0000002b, 0 1px 3px #0000001f;
  color: var(--text);
}
.icon-button {
  flex: none; display: grid; place-items: center; width: 30px; height: 30px;
  border-radius: 8px; color: var(--muted);
  transition: background .12s ease, color .12s ease;
}
.icon-button:hover { background: var(--hover); color: var(--text); }
.icon-button:active { background: var(--pressed); }
.icon-button:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.icon-button svg {
  width: 17px; height: 17px; fill: none; stroke: currentColor;
  stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
}
.divider { flex: none; width: 1px; height: 18px; margin: 0 4px; background: var(--line); }
</style>
