<script setup lang="ts">
import { computed, nextTick, reactive, watch } from 'vue';
import type { AddressSuggestion, AddressSuggestionState } from '../api/bridge';
import { t } from '../i18n';
import { applyWindowAppearance } from '../bootstrap';

const state = reactive<AddressSuggestionState>({ query: '', rows: [], selected: -1, mode: '', dark: false });
const labels = computed<Record<string, string>>(() => ({
  input: t('suggestions.type.input'), history: t('suggestions.type.history'),
  bookmark: t('suggestions.type.bookmark'), page: t('suggestions.type.page'),
  search: t('suggestions.type.search'), tab: t('suggestions.type.tab'),
  command: t('suggestions.type.command'),
}));
const heading = computed(() => {
  if (state.mode === 'tabs') return t('suggestions.tabsHeading');
  if (state.mode === 'commands') return t('suggestions.commandsHeading');
  return state.query.trim() ? t('suggestions.matched') : t('suggestions.recent');
});

function choose(index: number): void {
  window.addressSuggestions.act('choose', index);
}

window.addressSuggestions.onState(next => {
  applyWindowAppearance({ dark: next.dark, language: next.language, ui: next.ui });
  Object.assign(state, next);
});

function parts(text: string): { text: string; match: boolean }[] {
  const query = state.query.trim();
  const index = query ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : -1;
  if (index < 0) return [{ text, match: false }];
  return [
    { text: text.slice(0, index), match: false },
    { text: text.slice(index, index + query.length), match: true },
    { text: text.slice(index + query.length), match: false },
  ];
}

function subtitle(row: AddressSuggestion): string {
  if (row.type === 'command') return row.subtitle ?? '';
  if (row.type === 'input' && row.url.startsWith('https://www.bing.com/search?')) return t('suggestions.searchBing');
  if (row.type === 'input' && row.url.startsWith('https://www.google.com/search?')) return t('suggestions.searchGoogle');
  return row.url;
}

watch(() => state.selected, () => {
  void nextTick(() => document.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }));
});
</script>

<template>
  <section class="suggestions" :aria-label="t('suggestions.region')">
    <div class="suggestions-heading">{{ heading }}</div>
    <div class="suggestions-list" role="listbox" :aria-label="t('suggestions.list')">
      <button
        v-for="(row, index) in state.rows" :key="row.type + row.url"
        class="suggestion" type="button" role="option" tabindex="-1"
        :aria-selected="state.selected === index" :title="row.title + '\n' + subtitle(row)"
        @mousedown.prevent @click="choose(index)"
      >
        <span class="suggestion-icon" :data-type="row.type" aria-hidden="true">
          <svg v-if="row.type === 'history'" viewBox="0 0 24 24"><path d="M3 11a9 9 0 1 1 2.5 7M3 4v7h7m2-4v5l3 2"/></svg>
          <svg v-else-if="row.type === 'bookmark'" viewBox="0 0 24 24"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z"/></svg>
          <svg v-else-if="row.type === 'page'" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18m-13 5h8"/></svg>
          <svg v-else-if="row.type === 'tab'" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="15" rx="2"/><path d="M7 9h10M7 13h6"/></svg>
          <svg v-else-if="row.type === 'command'" viewBox="0 0 24 24"><path d="m4 17 6-6-6-6M12 19h8"/></svg>
          <svg v-else-if="row.type === 'search'" viewBox="0 0 24 24"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>
          <svg v-else viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg>
        </span>
        <span class="suggestion-copy">
          <span class="suggestion-title"><span v-for="(part, partIndex) in parts(row.title)" :key="partIndex" :class="{ match: part.match }">{{ part.text }}</span></span>
          <span class="suggestion-url"><span v-for="(part, partIndex) in parts(subtitle(row))" :key="partIndex" :class="{ match: part.match }">{{ part.text }}</span></span>
        </span>
        <span class="suggestion-type">{{ labels[row.type] }}</span>
        <svg class="suggestion-enter" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5v8H5m5-5-5 5 5 5"/></svg>
      </button>
    </div>
    <footer><span><kbd>↑</kbd><kbd>↓</kbd> {{ t('suggestions.keySelect') }}</span><span><kbd>Enter</kbd> {{ t('suggestions.keyOpen') }}</span><span><kbd>Esc</kbd> {{ t('suggestions.keyClose') }}</span></footer>
  </section>
</template>

<style scoped>
:global(html), :global(body) { height: 100%; background: transparent; overflow: hidden; }
:global(#app) { height: 100%; padding: 4px 0 8px; }
.suggestions { height: 100%; display: flex; flex-direction: column; padding: 7px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); box-shadow: 0 4px 8px #00000012; }
.suggestions-heading { padding: 4px 10px 7px; color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); letter-spacing: .04em; }
.suggestions-list { flex: 1; min-height: 0; overflow-y: auto; scrollbar-width: thin; }
.suggestion { display: flex; align-items: center; gap: 11px; width: 100%; height: 54px; padding: 7px 10px; border-radius: 7px; text-align: left; }
.suggestion:hover { background: var(--field); }
.suggestion[aria-selected=true] { background: var(--subtle); box-shadow: inset 2px 0 var(--focus-strong); }
.suggestion-icon { display: grid; place-items: center; flex: none; width: 30px; height: 30px; border-radius: 7px; background: var(--field); color: var(--muted); }
.suggestion-icon[data-type=bookmark] { color: var(--star); }
.suggestion-icon[data-type=page] { color: var(--green); }
.suggestion-icon[data-type=search], .suggestion-icon[data-type=command] { color: var(--green); }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.suggestion-copy { flex: 1; min-width: 0; display: grid; gap: 3px; }
.suggestion-title, .suggestion-url { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.suggestion-title { font-size: calc(13px * var(--ui-font-scale, 1)); }
.suggestion-url { color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); }
.match { color: var(--green); font-weight: 600; }
.suggestion-type { flex: none; color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); }
.suggestion-enter { flex: none; width: 14px; color: var(--green); opacity: 0; }
.suggestion[aria-selected=true] .suggestion-enter { opacity: 1; }
footer { display: flex; align-items: center; gap: 15px; padding: 7px 10px 0; border-top: 1px solid var(--line); color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); }
footer span { display: inline-flex; align-items: center; gap: 3px; }
kbd { font: inherit; min-width: 14px; padding: 1px 3px; border: 1px solid var(--line); border-radius: 3px; text-align: center; }
</style>
