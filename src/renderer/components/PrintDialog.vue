<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { bridge, type PrintPrinter } from '../api/bridge';
import { act } from '../store/browser';
import { t } from '../i18n';

const props = defineProps<{ title: string; url: string }>();
const dialog = ref<HTMLDialogElement>();
const printers = ref<PrintPrinter[]>([]);
const loading = ref(false);
const printerError = ref('');
const deviceName = ref('');
const copies = ref(1);
const color = ref<'color' | 'mono'>('color');
const duplex = ref<'simplex' | 'longEdge' | 'shortEdge'>('simplex');
const orientation = ref<'portrait' | 'landscape'>('portrait');
const background = ref(false);
const busy = ref<'' | 'print' | 'pdf' | 'system'>('');
const error = ref('');

const heading = computed(() => props.title.trim() || t('print.untitled'));
const selectedDetail = computed(() => {
  const printer = printers.value.find(item => item.name === deviceName.value);
  return printer ? printer.description : '';
});

onMounted(() => {
  document.title = t('print.title');
  dialog.value?.showModal();
  void loadPrinters();
});

function dismiss() {
  if (!busy.value) act('dismiss-print-dialog');
}

function clampCopies() {
  const value = Number(copies.value);
  copies.value = Number.isFinite(value) ? Math.min(99, Math.max(1, Math.trunc(value))) : 1;
}

function currentSettings() {
  clampCopies();
  return {
    deviceName: deviceName.value,
    copies: copies.value,
    color: color.value === 'color',
    duplexMode: duplex.value,
    landscape: orientation.value === 'landscape',
    printBackground: background.value,
  };
}

async function loadPrinters() {
  if (loading.value || busy.value) return;
  loading.value = true;
  printerError.value = '';
  try {
    const result = await bridge.managePrint('printers');
    if (result.error) {
      printerError.value = result.error;
      return;
    }
    printers.value = result.printers ?? [];
    if (deviceName.value && !printers.value.some(item => item.name === deviceName.value)) deviceName.value = '';
  } catch {
    printerError.value = t('print.error.printers');
  } finally {
    loading.value = false;
  }
}

async function run(action: 'print' | 'system' | 'pdf') {
  if (busy.value) return;
  error.value = '';
  const settings = currentSettings();
  busy.value = action;
  try {
    const result = await bridge.managePrint(action, settings);
    if (result.error) {
      error.value = result.error;
    } else if (result.ok) {
      act('dismiss-print-dialog');
    }
  } catch {
    error.value = t(action === 'pdf' ? 'print.error.pdfFailed' : 'print.error.failed');
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="print-title" @cancel.prevent="dismiss">
    <div class="content">
      <h2 id="print-title">{{ t('print.title') }}</h2>
      <p class="doc-title" :title="heading">{{ heading }}</p>
      <p v-if="url" class="doc-url" dir="ltr" :title="url">{{ url }}</p>

      <h3>{{ t('print.printer') }}</h3>
      <div class="printer-row">
        <select v-model="deviceName" :aria-label="t('print.printer')" :disabled="busy !== '' || loading">
          <option value="">{{ t('print.systemDefault') }}</option>
          <option v-for="item in printers" :key="item.name" :value="item.name">
            {{ item.displayName }}{{ item.isDefault ? ' · ' + t('print.defaultBadge') : '' }}
          </option>
        </select>
        <button
          type="button"
          class="icon-button"
          :class="{ spinning: loading }"
          :title="t('print.refresh')"
          :aria-label="t('print.refresh')"
          :disabled="busy !== '' || loading"
          @click="loadPrinters"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/>
            <path d="M21 3v5h-5"/>
          </svg>
        </button>
      </div>
      <p v-if="loading" class="hint">{{ t('print.loading') }}</p>
      <p v-else-if="printerError" class="hint error" role="alert">{{ printerError }}</p>
      <p v-else-if="!printers.length" class="hint">{{ t('print.empty') }}</p>
      <p v-else-if="selectedDetail" class="hint">{{ selectedDetail }}</p>

      <h3>{{ t('print.settings') }}</h3>
      <div class="grid">
        <label class="field">
          <span>{{ t('print.copies') }}</span>
          <input v-model.number="copies" type="number" min="1" max="99" step="1" :disabled="busy !== ''" @blur="clampCopies">
        </label>
        <label class="field">
          <span>{{ t('print.color') }}</span>
          <select v-model="color" :disabled="busy !== ''">
            <option value="color">{{ t('print.color.color') }}</option>
            <option value="mono">{{ t('print.color.mono') }}</option>
          </select>
        </label>
        <label class="field">
          <span>{{ t('print.duplex') }}</span>
          <select v-model="duplex" :disabled="busy !== ''">
            <option value="simplex">{{ t('print.duplex.simplex') }}</option>
            <option value="longEdge">{{ t('print.duplex.longEdge') }}</option>
            <option value="shortEdge">{{ t('print.duplex.shortEdge') }}</option>
          </select>
        </label>
        <label class="field">
          <span>{{ t('print.orientation') }}</span>
          <select v-model="orientation" :disabled="busy !== ''">
            <option value="portrait">{{ t('print.orientation.portrait') }}</option>
            <option value="landscape">{{ t('print.orientation.landscape') }}</option>
          </select>
        </label>
      </div>
      <label class="check">
        <input v-model="background" type="checkbox" :disabled="busy !== ''">
        <span>{{ t('print.background') }}</span>
      </label>
      <p v-if="error" class="error-banner" role="alert">{{ error }}</p>
    </div>
    <div class="actions">
      <button type="button" :disabled="busy !== ''" @click="run('pdf')">
        {{ busy === 'pdf' ? t('print.saving') : t('print.pdf') }}
      </button>
      <button type="button" :disabled="busy !== ''" @click="run('system')">
        {{ t('print.systemDialog') }}
      </button>
      <span class="spacer"></span>
      <button type="button" :disabled="busy !== ''" @click="dismiss">{{ t('common.cancel') }}</button>
      <button type="button" class="primary" :disabled="busy !== ''" @click="run('print')">
        {{ busy === 'print' ? t('print.printing') : t('print.submit') }}
      </button>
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
h2 {
  margin: 0;
  font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif);
  font-size: calc(20px * var(--ui-font-scale, 1));
  font-weight: 600;
  line-height: 28px;
}
.doc-title {
  margin: 5px 0 0;
  color: var(--green);
  font-size: calc(13px * var(--ui-font-scale, 1));
  font-weight: 500;
  line-height: 20px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.doc-url {
  margin: 2px 0 0;
  color: var(--muted);
  font-size: calc(12px * var(--ui-font-scale, 1));
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
h3 {
  margin: 17px 0 8px;
  font-size: calc(13px * var(--ui-font-scale, 1));
  line-height: 19px;
  font-weight: 600;
}
.printer-row { display: flex; gap: 8px; }
select, input[type="number"] {
  height: 36px;
  min-width: 0;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--field);
  color: var(--text);
  font-size: calc(13px * var(--ui-font-scale, 1));
}
select:focus-visible, input[type="number"]:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: -1px; }
select:disabled, input:disabled { opacity: .55; cursor: default; }
.printer-row select { flex: 1; }
.icon-button {
  flex: none;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: var(--field);
  color: var(--green);
}
.icon-button:hover:not(:disabled) { background: var(--hover); }
.icon-button svg {
  width: 17px;
  height: 17px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.icon-button.spinning svg { animation: print-spin .8s linear infinite; }
@keyframes print-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .icon-button.spinning svg { animation: none; } }
.hint {
  margin: 6px 0 0;
  color: var(--muted);
  font-size: calc(12px * var(--ui-font-scale, 1));
  line-height: 18px;
}
.hint.error, .error-banner { color: var(--danger); }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 14px; }
.field { display: block; min-width: 0; }
.field span {
  display: block;
  margin-bottom: 6px;
  color: var(--muted);
  font-size: calc(12px * var(--ui-font-scale, 1));
  font-weight: 500;
  line-height: 17px;
}
.field input, .field select { width: 100%; }
.check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  font-size: calc(13px * var(--ui-font-scale, 1));
  font-weight: 500;
  line-height: 20px;
  cursor: pointer;
}
.check input { width: 16px; height: 16px; margin: 0; accent-color: var(--green); cursor: pointer; }
.error-banner {
  margin: 10px 0 0;
  font-size: calc(12px * var(--ui-font-scale, 1));
  line-height: 18px;
}
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 24px;
  border-top: 1px solid var(--line);
}
.actions .spacer { flex: 1; }
.actions button {
  flex: none;
  height: 36px;
  padding: 0 14px;
  border-radius: 18px;
  background: var(--field);
  color: var(--green);
  font-size: calc(13px * var(--ui-font-scale, 1));
  font-weight: 500;
  white-space: nowrap;
}
.actions button:hover:not(:disabled) { background: var(--hover); }
.actions button.primary { padding: 0 20px; background: var(--primary); color: #fff; font-weight: 600; }
.actions button.primary:hover:not(:disabled) { background: var(--primary-hover); }
</style>
