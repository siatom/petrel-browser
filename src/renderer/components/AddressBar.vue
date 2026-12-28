<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { bridge, type AddressSuggestion } from '../api/bridge';
import { act, activeTab, state } from '../store/browser';
import { onAddressInput, onFocus } from '../store/browser';

const inputRef = ref<HTMLInputElement>();
const suggestions = ref<AddressSuggestion[]>([]);
const selected = ref(-1);
const focused = ref(false);
let request = 0;
let composing = false;
let previousTab: number | undefined;
let previousPanel: string | null | undefined;
let previousAddress = '';

const tab = computed(() => activeTab());
const url = computed(() => tab.value?.error || (tab.value?.url === 'about:blank' ? '' : tab.value?.url) || '');
const bookmarked = computed(() => state.bookmarks.some(item => item.url === url.value));
const starDisabled = computed(() => Boolean(tab.value?.error) || !/^https?:\/\//i.test(url.value));
const starLabel = computed(() => bookmarked.value ? '移除当前网页的书签' : '收藏当前网页');

function syncAddress(): void {
  const input = inputRef.value;
  if (!input) return;
  const value = url.value;
  if (previousTab !== state.active || previousPanel !== state.panel) closeSuggestions();
  if (previousTab !== state.active || previousPanel !== state.panel || document.activeElement !== input) {
    input.value = value;
  }
  previousTab = state.active;
  previousPanel = state.panel;
  previousAddress = value;
}

watch(() => [state.active, state.panel, state.tabs] as const, syncAddress);

onMounted(() => {
  syncAddress();
  onAddressInput(value => {
    const input = inputRef.value;
    if (!input) return;
    input.focus();
    input.value = value.value;
    input.setSelectionRange(value.selectionStart, value.selectionEnd, value.selectionDirection);
    void suggest(value.value);
  });
  onFocus(() => {
    if (document.activeElement === inputRef.value) void suggest('');
    inputRef.value?.focus();
    inputRef.value?.select();
  });
  bridge.onAddressClosed(reason => {
    clearSuggestions();
    if (reason === 'escape') {
      restore();
      inputRef.value?.select();
    }
    if (reason === 'chosen') inputRef.value?.blur();
  });
});

function clearSuggestions(): void {
  request++;
  suggestions.value = [];
  selected.value = -1;
}

function closeSuggestions(): void {
  clearSuggestions();
  bridge.addressCommand('close');
}

async function suggest(query: string): Promise<void> {
  clearSuggestions();
  const token = request;
  const input = inputRef.value;
  const form = input?.form;
  const emptyNewTab = !state.panel && !url.value;
  if (!input || !form || !focused.value || composing || query.length > 512 || (emptyNewTab && !query.trim())) {
    bridge.addressCommand('close');
    return;
  }
  const rect = form.getBoundingClientRect();
  try {
    const result = await bridge.suggestAddress({ query, bounds: { x: rect.left, y: rect.bottom, width: rect.width } });
    if (token !== request || !focused.value || composing) return;
    suggestions.value = result.rows;
    selected.value = query.trim() && result.rows.length ? 0 : -1;
    bridge.addressCommand('select', selected.value);
  } catch {
    if (token === request) closeSuggestions();
  }
}

function onInput(event: Event): void {
  if (composing || (event as InputEvent).isComposing) return;
  void suggest(inputRef.value?.value ?? '');
}

function onInputFocus(): void {
  focused.value = true;
  void suggest('');
}

function onInputBlur(): void {
  focused.value = false;
  closeSuggestions();
  restore();
}

function startComposition(): void {
  composing = true;
  closeSuggestions();
}

function endComposition(): void {
  composing = false;
  void suggest(inputRef.value?.value ?? '');
}

async function onKeydown(event: KeyboardEvent): Promise<void> {
  if (composing || event.isComposing) {
    if (event.key === 'Enter') event.preventDefault();
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    submit();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeSuggestions();
    restore();
    return;
  }
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
  event.preventDefault();
  if (!suggestions.value.length) await suggest(inputRef.value?.value ?? '');
  if (!suggestions.value.length || !focused.value) return;
  const count = suggestions.value.length;
  selected.value = event.key === 'ArrowDown' ? (selected.value + 1) % count
    : selected.value < 0 ? count - 1 : (selected.value - 1 + count) % count;
  bridge.addressCommand('select', selected.value);
}

function submit(): void {
  const input = inputRef.value;
  if (!input || composing) return;
  const target = suggestions.value[selected.value]?.url ?? input.value;
  if (!target.trim()) return;
  closeSuggestions();
  previousAddress = target;
  input.value = target;
  act('navigate', target);
  input.blur();
}

function restore(): void {
  if (inputRef.value) inputRef.value.value = previousAddress;
}
</script>

<template>
  <form id="address-form" class="field" @submit.prevent="submit">
    <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
    <input
      id="address"
      ref="inputRef"
      aria-label="地址栏"
      placeholder="搜索或输入网址"
      autocomplete="off"
      spellcheck="false"
      role="combobox"
      aria-autocomplete="list"
      aria-haspopup="listbox"
      aria-controls="address-options"
      :aria-expanded="suggestions.length > 0"
      :aria-activedescendant="selected >= 0 ? 'address-option-' + selected : undefined"
      @focus="onInputFocus"
      @blur="onInputBlur"
      @input="onInput"
      @keydown="onKeydown"
      @compositionstart="startComposition"
      @compositionend="endComposition"
    >
    <div id="address-options" class="sr-only" role="listbox" aria-label="地址建议" :hidden="!suggestions.length">
      <div v-for="(row, index) in suggestions" :id="'address-option-' + index" :key="row.url" role="option" :aria-selected="selected === index">{{ row.title }}，{{ row.url }}</div>
    </div>
    <button
      type="button"
      class="icon bookmark-star"
      :class="{ 'is-bookmarked': bookmarked }"
      id="bookmark-toggle"
      :aria-label="starLabel"
      :aria-pressed="bookmarked"
      :title="starLabel + ' (Ctrl+D)'"
      :disabled="starDisabled"
      @click="act('bookmark-toggle')"
    >
      <svg class="lucide-icon bookmark-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z"/></svg>
    </button>
  </form>
</template>
