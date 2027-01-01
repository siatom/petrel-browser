<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { activeEngine, defaultGoogleTemplate, engine, engineDisplayName, engineSpec, engineSpecOf, groups, isChat, placeholder } from '../store/engine';
import { bridge, type AddressSuggestion } from '../api/bridge';
import { act, activeTab, state } from '../store/browser';
import { onAddressInput, onFocus } from '../store/browser';
import petrelIcon from '../../../assets/branding/petrel-icon-32.png';
import { t } from '../i18n';

const inputRef = ref<HTMLInputElement>();
const suggestions = ref<AddressSuggestion[]>([]);
const selected = ref(-1);
const focused = ref(false);
const inputValue = ref('');
let request = 0;
let suggestTimer: number | undefined;
let copyTimer: number | undefined;
let composing = false;
let previousTab: number | undefined;
let previousPanel: string | null | undefined;
let previousAddress = '';

const tab = computed(() => activeTab());
const url = computed(() => tab.value?.error || (tab.value?.url === 'about:blank' ? '' : tab.value?.url) || '');
function prettyUrl(value: string): string {
  if (!/^https?:\/\//i.test(value)) return value;
  return value.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '');
}
const displayUrl = computed(() => prettyUrl(url.value));
const site = computed(() => {
  if (!/^https?:\/\//i.test(url.value)) return null;
  try {
    const parsed = new URL(url.value);
    return { origin: parsed.origin, host: parsed.host, secure: parsed.protocol === 'https:' };
  } catch {
    return null;
  }
});
function openSiteControls(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  act('site-controls', { x: rect.left, y: rect.bottom + 4 });
}
const blank = computed(() => Boolean(tab.value && !state.panel && !url.value && !tab.value.loading));
const suggestionEngine = computed(() => blank.value ? engineSpec.value : 'Google');
const engineLabel = computed(() => engineDisplayName(activeEngine.value));
function changeEngine(): void {
  closeSuggestions();
  inputRef.value?.focus();
  void suggest(inputRef.value?.value ?? '');
}

const starDisabled = computed(() => Boolean(tab.value?.error) || !/^https?:\/\//i.test(url.value));
const adblockCount = computed(() => tab.value?.adblockCount ?? 0);
const adblockVisible = computed(() => adblockCount.value > 0 && !state.panel && !tab.value?.error && !tab.value?.home);
const adblockLabel = computed(() => t('address.adblockCount', { count: adblockCount.value }));
function openAdblock(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  act('adblock-popup', { x: rect.left, y: rect.bottom + 4 });
}
const readerActive = computed(() => Boolean(tab.value?.readerActive));
const readerDisabled = computed(() => starDisabled.value || Boolean(state.panel) || Boolean(tab.value?.home) || tab.value?.readerAvailable === false);
const readerVisible = computed(() => readerActive.value || !readerDisabled.value);
const readerLabel = computed(() => readerActive.value ? t('address.readerExit') : t('address.reader'));
const readerTitle = computed(() => readerActive.value ? t('address.readerTitleExit') : t('address.readerTitle'));
const copyVisible = computed(() => Boolean(url.value) && !tab.value?.error);
const clearVisible = computed(() => focused.value && inputValue.value.length > 0);
const zoomPercent = computed(() => Math.round((state.pageControls?.zoomFactor ?? 1) * 100));
const zoomVisible = computed(() => zoomPercent.value !== 100 && !state.panel);
const zoomTitle = computed(() => t('address.zoomBadge', { percent: zoomPercent.value }));
function openZoomMenu(event: MouseEvent): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  act('zoom-menu', { x: rect.left, y: rect.bottom + 4 });
}
function clearInput(): void {
  const input = inputRef.value;
  if (!input) return;
  input.value = '';
  inputValue.value = '';
  input.focus();
  void suggest('');
}
function onFormContextMenu(event: MouseEvent): void {
  const target = event.target;
  if (target instanceof Element && target.closest('button, select, option')) return;
  event.preventDefault();
  const input = inputRef.value;
  if (!input) return;
  if (document.activeElement !== input) input.focus();
  closeSuggestions();
  const start = input.selectionStart ?? 0;
  const end = input.selectionEnd ?? 0;
  act('address-context-menu', {
    x: event.clientX,
    y: event.clientY,
    value: input.value,
    selection: end > start ? input.value.slice(start, end) : '',
    pageUrl: url.value,
    title: tab.value?.title ?? '',
    engine: engineSpecOf(activeEngine.value),
  });
}
const copied = ref(false);
const copyLabel = computed(() => copied.value ? t('address.copied') : t('address.copy'));
function copyAddress(): void {
  if (!url.value) return;
  act('copy-address');
  copied.value = true;
  window.clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => { copied.value = false; }, 1600);
}

function syncAddress(): void {
  const input = inputRef.value;
  if (!input) return;
  const value = document.activeElement === input ? url.value : displayUrl.value;
  if (previousTab !== state.active || previousPanel !== state.panel) closeSuggestions();
  if (previousTab !== state.active || previousPanel !== state.panel || document.activeElement !== input) {
    input.value = value;
    if (document.activeElement !== input) inputValue.value = value;
  }
  previousTab = state.active;
  previousPanel = state.panel;
  previousAddress = url.value;
}

watch(
  () => [state.active, state.panel, tab.value?.url, tab.value?.error, tab.value?.loading, tab.value?.home] as const,
  syncAddress,
);

onMounted(() => {
  syncAddress();
  onAddressInput(value => {
    const input = inputRef.value;
    if (!input) return;
    input.focus();
    input.value = value.value;
    inputValue.value = value.value;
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
  window.clearTimeout(suggestTimer);
  suggestTimer = undefined;
  suggestions.value = [];
  selected.value = -1;
}

function scheduleSuggest(query: string): void {
  window.clearTimeout(suggestTimer);
  suggestTimer = window.setTimeout(() => {
    suggestTimer = undefined;
    void suggest(query);
  }, 40);
}

onBeforeUnmount(() => {
  window.clearTimeout(suggestTimer);
  window.clearTimeout(copyTimer);
});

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
  if ((blank.value && isChat.value) || !input || !form || !focused.value || composing || query.length > 512 || (emptyNewTab && !query.trim())) {
    bridge.addressCommand('close');
    return;
  }
  const rect = form.getBoundingClientRect();
  try {
    const result = await bridge.suggestAddress({ query, engine: suggestionEngine.value, bounds: { x: rect.left, y: rect.bottom, width: rect.width } });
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
  inputValue.value = inputRef.value?.value ?? '';
  scheduleSuggest(inputValue.value);
}

function onInputFocus(): void {
  focused.value = true;
  const input = inputRef.value;
  if (input && input.value === displayUrl.value) input.value = url.value;
  inputValue.value = input?.value ?? '';
  void suggest('');
}

function onInputBlur(event: FocusEvent): void {
  focused.value = false;
  closeSuggestions();
  if (event.relatedTarget instanceof HTMLSelectElement && event.relatedTarget.id === 'engine') return;
  restore();
  if (inputRef.value) inputRef.value.value = displayUrl.value;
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
  const chosen = suggestions.value[selected.value];
  if (chosen && (chosen.type === 'tab' || chosen.type === 'command')) {
    bridge.addressCommand('choose', selected.value);
    input.blur();
    return;
  }
  const target = chosen?.url ?? input.value;
  if (!target.trim()) return;
  closeSuggestions();
  previousAddress = target;
  input.value = target;
  const current = blank.value ? activeEngine.value : undefined;
  act('navigate', !current || (current.id === 'google' && current.template === defaultGoogleTemplate)
    ? target : { input: target, engine: engineSpecOf(current) });
  input.blur();
}

function restore(): void {
  if (inputRef.value) {
    inputRef.value.value = previousAddress;
    inputValue.value = previousAddress;
  }
}
</script>

<template>
  <form id="address-form" class="field" @submit.prevent="submit" @contextmenu="onFormContextMenu">
    <label v-if="blank" class="engine-picker" @pointerdown="closeSuggestions">
      <img :src="activeEngine.icon" width="16" height="16" alt="" draggable="false">
      <select id="engine" v-model="engine" :title="t('address.switchEngineTitle', { engine: engineLabel })" :aria-label="t('address.switchEngineLabel', { engine: engineLabel })" @change="changeEngine">
        <optgroup v-for="group in groups" :key="group.label" :label="group.label">
          <option v-for="item in group.items" :key="item.id" :value="item.id" :style="{ '--engine-icon': 'url(&quot;' + item.icon + '&quot;)' }">
            {{ engineDisplayName(item) }}
          </option>
        </optgroup>
      </select>
    </label>
    <img v-else-if="state.panel" class="brand-icon" :src="petrelIcon" width="16" height="16" alt="" draggable="false">
    <button
      v-else-if="site"
      type="button"
      id="site-controls"
      class="icon site-controls"
      :title="t('address.siteInfo')"
      :aria-label="t('address.siteInfo')"
      aria-haspopup="dialog"
      @click="openSiteControls"
    >
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 7h8M16 7h4M4 17h4M12 17h8"/>
        <circle cx="14" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>
      </svg>
    </button>
    <svg v-else class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
    <input
      id="address"
      ref="inputRef"
      :aria-label="t('address.label')"
      :placeholder="blank ? placeholder : t('address.placeholder')"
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
    <div id="address-options" class="sr-only" role="listbox" :aria-label="t('address.suggestions')" :hidden="!suggestions.length">
      <div v-for="(row, index) in suggestions" :id="'address-option-' + index" :key="row.url" role="option" :aria-selected="selected === index">{{ row.title }}{{ t('address.suggestionSeparator') }}{{ row.url }}</div>
    </div>
    <button
      v-if="clearVisible"
      type="button"
      class="icon address-clear"
      id="address-clear"
      :aria-label="t('address.clear')"
      :title="t('address.clear')"
      @mousedown.prevent
      @click="clearInput"
    >
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
    </button>
    <button
      v-if="zoomVisible"
      type="button"
      class="zoom-badge"
      id="zoom-badge"
      :aria-label="zoomTitle"
      :title="zoomTitle"
      @click="openZoomMenu"
    >{{ zoomPercent }}%</button>
    <button
      v-if="copyVisible"
      type="button"
      class="icon address-copy"
      id="address-copy"
      :aria-label="copyLabel"
      :title="copyLabel"
      @click="copyAddress"
    >
      <svg v-if="copied" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
      <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
        <rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>
        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>
      </svg>
    </button>
    <button
      v-if="adblockVisible"
      type="button"
      id="adblock-status"
      class="icon adblock-toggle"
      :aria-label="adblockLabel"
      :title="adblockLabel"
      aria-haspopup="dialog"
      @click="openAdblock"
    >
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>
        <path d="m9 12 2 2 4-4"/>
      </svg>
    </button>
    <button
      v-if="readerVisible"
      type="button"
      class="icon reader-toggle"
      id="reader-toggle"
      :aria-label="readerLabel"
      :title="readerTitle"
      :aria-pressed="readerActive"
      @click="act('reader-toggle')"
    >
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 7v14"/>
        <path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>
      </svg>
    </button>
  </form>
</template>

<style scoped>
.brand-icon { width: 16px; height: 16px; flex: none; object-fit: contain; }
.site-controls { display: grid; place-items: center; width: 26px; height: 26px; margin: 0 -4px 0 -8px; border-radius: 6px; color: var(--search-icon); }
.site-controls .lucide-icon { width: 16px; height: 16px; }
.site-controls:hover { background: var(--hover); color: var(--text); }
.adblock-toggle { width: 28px; height: 26px; margin-right: -6px; color: var(--green); }
.adblock-toggle .lucide-icon { width: 16px; height: 16px; }
.adblock-toggle:hover { background: var(--hover); }
.reader-toggle { width: 28px; height: 26px; margin-right: -6px; color: var(--muted); }
.reader-toggle .lucide-icon { width: 16px; height: 16px; }
.reader-toggle:not(:disabled):hover { background: var(--hover); color: var(--green); }
.reader-toggle[aria-pressed="true"] { color: var(--green); background: var(--subtle); }
.address-clear { display: grid; place-items: center; flex: none; width: 24px; height: 24px; margin-right: -6px; border-radius: 6px; color: var(--muted); }
.address-clear .lucide-icon { width: 14px; height: 14px; }
.address-clear:hover { background: var(--hover); color: var(--text); }
.zoom-badge {
  flex: none; min-width: 40px; height: 24px; padding: 0 6px; border-radius: 6px;
  color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); font-weight: 600;
  font-variant-numeric: tabular-nums; white-space: nowrap;
  transition: background .15s ease, color .15s ease;
}
.zoom-badge:hover { background: var(--hover); color: var(--text); }
.address-copy { width: 28px; height: 26px; margin-right: -6px; color: var(--muted); opacity: 0; visibility: hidden; transition: opacity .15s, color .15s, background .15s; }
.address-copy .lucide-icon { width: 16px; height: 16px; }
#address-form:hover .address-copy, #address-form:focus-within .address-copy { opacity: 1; visibility: visible; }
.address-copy:hover { background: var(--hover); color: var(--green); }
.address-copy:active { background: var(--pressed); }
@media (prefers-reduced-motion: reduce) { .address-copy { transition: none; } }
.engine-picker {
  position: relative;
  display: grid;
  place-items: center;
  flex: none;
  width: 26px;
  height: 26px;
  margin: 0 -4px 0 -8px;
  border-radius: 6px;
}
.engine-picker:hover, .engine-picker:has(select:open) { background: var(--hover); }
.engine-picker:has(select:focus-visible) { outline: 2px solid var(--focus-strong); }
.engine-picker select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
#engine, #engine::picker(select) { appearance: base-select; }
#engine::picker(select) {
  margin-top: 9px;
  min-width: 164px;
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 4px 14px #0002;
  font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif);
  font-size: calc(13px * var(--ui-font-scale, 1));
  line-height: 18px;
}
#engine optgroup { padding: 0; color: var(--muted); font-weight: 500; font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 20px; }
#engine optgroup + optgroup { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--line); }
#engine option {
  color: var(--text);
  font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif);
  font-size: calc(13px * var(--ui-font-scale, 1));
  line-height: 18px;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 10px;
  border-radius: 6px;
  cursor: pointer;
}
#engine option::before {
  content: "";
  flex: 0 0 16px;
  height: 16px;
  background: var(--engine-icon) center / contain no-repeat;
}
#engine option:checked { background: var(--subtle); color: var(--green); }
#engine option:hover, #engine option:focus-visible { background: var(--hover); }
#engine option::checkmark { order: 1; margin-left: auto; font-size: calc(12px * var(--ui-font-scale, 1)); }
</style>
