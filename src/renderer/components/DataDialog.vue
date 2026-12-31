<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { bridge } from '../api/bridge';
import { act } from '../store/browser';
import { t } from '../i18n';

const { origin } = defineProps<{ origin: string }>();
const minutes = ref(0);
const ranges = computed(() => [[15, t('data.range.15m')], [60, t('data.range.1h')], [1440, t('data.range.24h')], [10080, t('data.range.7d')], [40320, t('data.range.4w')], [0, t('data.range.all')]] as const);

function unavailable(key: string) {
  return minutes.value !== 0 && (key === 'sites' || key === 'cache');
}

function changeRange(value: number) {
  minutes.value = value;
  selected.value = selected.value.filter(key => !unavailable(key));
  error.value = '';
}
const icons: Record<string, string> = {
  history: 'M3 12a9 9 0 1 1 2.6 6.4M3 5v7h6m3-5v5l3 2',
  sites: 'M12 3a9 9 0 1 0 9 9 5 5 0 0 1-5-5 4 4 0 0 1-4-4ZM8 10h.01M10 16h.01M15 14h.01',
  cache: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 17l5-5 4 4 5-6 4 5M9 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
  downloads: 'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  passwords: 'M14 13a6 6 0 1 0-3-3l-8 8v3h4v-3h3v-2l4-3ZM17 7h.01',
};
const options = computed(() => [...(origin ? [
  ['sites', t('data.option.sites.title'), t('data.option.sites.hint')],
  ['cache', t('data.option.cache.title'), t('data.option.cache.hint')],
  ['history', t('data.option.history.title'), t('data.option.history.hint')],
] : [
  ['history', t('data.option.historyAll.title'), t('data.option.historyAll.hint')],
  ['sites', t('data.option.sitesAll.title'), t('data.option.sitesAll.hint')],
  ['cache', t('data.option.cacheAll.title'), t('data.option.cacheAll.hint')],
  ['downloads', t('data.option.downloads.title'), t('data.option.downloads.hint')],
]), ['passwords', t('data.option.passwords.title'), t('data.option.passwords.hint')]] as const);
const dialog = ref<HTMLDialogElement>();
const selected = ref(origin ? ['sites', 'cache'] : ['history', 'cache']);
const busy = ref(false);
const error = ref('');

onMounted(() => dialog.value?.showModal());

function dismiss() {
  if (!busy.value) act('dismiss-data-dialog');
}

async function remove() {
  if (busy.value || !selected.value.length) return;
  busy.value = true;
  error.value = '';
  try {
    const result = await bridge.clearBrowsingData([...selected.value], minutes.value);
    if (result.error) error.value = result.error;
    else act('dismiss-data-dialog');
  } catch {
    error.value = t('data.error.failed');
  } finally {
    busy.value = false;
  }
}
</script>


<template>
  <dialog ref="dialog" aria-labelledby="data-title" @cancel.prevent="dismiss">
    <div class="content">
      <h2 id="data-title">{{ origin ? t('data.title.site') : t('data.title.all') }}</h2>
      <div v-if="origin" class="origin" dir="ltr">{{ origin }}</div>
      <h3>{{ t('data.rangeLabel') }}</h3>
      <div class="range" role="group" :aria-label="t('data.rangeLabel')">
        <button v-for="[value, name] in ranges" :key="value" type="button"
          :aria-pressed="minutes === value" :disabled="busy" @click="changeRange(value)">
          {{ name }}
        </button>
      </div>
      <h3>{{ t('data.typesLabel') }} <span aria-live="polite">{{ t('data.selectedCount', { count: selected.length }) }}</span></h3>
      <label v-for="[key, title, hint] in options" :key="key">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons[key]" /></svg>
        <span>{{ title }}<small>{{ unavailable(key) ? t('data.onlyAllTime') : hint }}</small></span>
        <input v-model="selected" type="checkbox" :value="key" :disabled="busy || unavailable(key)">
      </label>
    </div>
    <div class="actions">
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="selected.includes('passwords')" class="warning">{{ t('data.warningPasswords') }}</p>
      <p v-else-if="origin">{{ t('data.refreshNote') }}</p>
      <button :disabled="busy" @click="dismiss">{{ t('common.cancel') }}</button>
      <button :disabled="busy || !selected.length" @click="remove">{{ busy ? t('data.deleting') : t('data.delete') }}</button>
    </div>
  </dialog>
</template>

<style scoped>
dialog {
  width: 100vw;
  height: 100vh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  color: var(--text);
  background: var(--surface);
  font-size: calc(14px * var(--ui-font-scale, 1));
}
dialog[open] { display: flex; flex-direction: column; }
.content { flex: 1; overflow: auto; padding: 21px 24px 12px; }
h2 { margin: 0; font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif); font-size: calc(20px * var(--ui-font-scale, 1)); font-weight: 600; line-height: 28px; }
.origin { margin-top: 5px; color: var(--green); overflow-wrap: anywhere; line-height: 20px; }
h3 { display: flex; justify-content: space-between; margin: 17px 0 8px; font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 19px; font-weight: 600; }
h3 span { color: var(--muted); font-weight: 400; font-size: calc(12px * var(--ui-font-scale, 1)); }
.range { display: grid; grid-template-columns: repeat(6, 1fr); gap: 2px; padding: 4px; background: var(--field); border-radius: 12px; }
dialog:lang(en) .range { grid-template-columns: repeat(3, 1fr); }
.range button { height: 32px; border-radius: 9px; color: var(--muted); font-size: calc(13px * var(--ui-font-scale, 1)); white-space: nowrap; }
.range button:hover { background: var(--hover); color: var(--text); }
.range button[aria-pressed=true] { background: var(--primary); color: white; font-weight: 600; }
label {
  display: grid;
  grid-template-columns: 20px 1fr 17px;
  align-items: center;
  gap: 12px;
  padding: 9px 12px;
  margin: 0 -4px 4px;
  line-height: 20px;
  border-radius: 11px;
  cursor: pointer;
  font-weight: 500;
}
label:has(:checked) { background: var(--subtle); }
label:has(:disabled) { color: var(--muted); cursor: default; }
label:has(:enabled):hover { background: var(--hover); }
label:focus-within { outline: 2px solid var(--focus-strong); }
svg { width: 20px; height: 20px; fill: none; stroke: var(--muted); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
label:has(:checked) svg { stroke: var(--green); }
input { width: 17px; height: 17px; margin: 0; accent-color: var(--green); cursor: inherit; }
small { display: block; margin-top: 2px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 18px; font-weight: 400; }
.actions { display: flex; align-items: center; justify-content: flex-end; gap: 10px; border-top: 1px solid var(--line); padding: 15px 24px; }
p { margin: 0 auto 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.warning, [role="alert"] { color: var(--danger); }
.actions button { flex: none; padding: 0 20px; height: 36px; border-radius: 18px; background: var(--field); color: var(--green); }
.actions button:hover { background: var(--hover); }
.actions button:last-child { background: var(--primary); color: white; }
.actions button:last-child:hover { background: var(--primary-hover); }
</style>
