<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { t } from '../../i18n';
import { acceleratorFromEvent, formatShortcutParts } from '../../utils/platform';

const props = withDefaults(defineProps<{ active: boolean; resetToken?: number }>(), { resetToken: 0 });
const groupOrder = ['tabs', 'navigation', 'panels', 'data'];
const groups = computed(() => groupOrder.map(id => ({
  id,
  title: t('settings.shortcuts.group.' + id),
  description: t('settings.shortcuts.group.' + id + 'Desc'),
  items: state.shortcuts.items.filter(item => item.group === id),
})).filter(group => group.items.length));
const editingId = ref<string | null>(null);

function actionLabel(id: string): string {
  return t('settings.shortcuts.action.' + id);
}

function defaultText(item: { defaultAccelerator: string }): string {
  return formatShortcutParts(item.defaultAccelerator).join('+');
}

function bindingLabel(item: { id: string; accelerator: string }): string {
  return `${actionLabel(item.id)}: ${formatShortcutParts(item.accelerator).join('+')}`;
}

function releaseCapture(): void {
  if (editingId.value === null) return;
  editingId.value = null;
  act('shortcut-capture', false);
}

function cancelCapture(): void {
  releaseCapture();
}

function beginCapture(id: string): void {
  if (editingId.value === id) return;
  editingId.value = id;
  act('shortcut-capture', true);
  void nextTick(() => {
    const button = document.querySelector<HTMLButtonElement>(`[data-shortcut-id="${CSS.escape(id)}"]`);
    button?.focus();
  });
}

function onBindingBlur(id: string): void {
  if (editingId.value === id) releaseCapture();
}

function onCaptureKeydown(id: string, event: KeyboardEvent): void {
  if (editingId.value !== id) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') {
    cancelCapture();
    return;
  }
  if (['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph', 'CapsLock'].includes(event.key)) return;
  const accelerator = acceleratorFromEvent(event);
  if (!accelerator) return;
  editingId.value = null;
  act('shortcut-capture', false);
  act('shortcut-set', { id, accelerator });
}

function resetOne(id: string): void {
  releaseCapture();
  act('shortcut-reset', id);
}

watch(() => [state.panel === 'settings', props.active] as const, ([open, active]) => {
  if (!open || !active) releaseCapture();
}, { immediate: true });

watch(() => props.resetToken, () => {
  if (!props.active) return;
  releaseCapture();
  act('shortcut-reset-all');
});

onMounted(() => window.addEventListener('blur', cancelCapture));
onBeforeUnmount(() => {
  window.removeEventListener('blur', cancelCapture);
  releaseCapture();
});
</script>

<template>
  <div id="settings-section-shortcuts" class="settings-section" role="tabpanel" :aria-label="t('settings.category.shortcuts')">
    <div class="settings-card">
      <h2>{{ t('settings.shortcuts.section') }}</h2>
      <p>{{ t('settings.shortcuts.description') }}</p>
      <p v-if="editingId" class="settings-meta shortcut-capture-status" role="status">{{ t('settings.shortcuts.captureHint') }}</p>
      <p v-if="state.shortcuts.message" class="shortcut-message" role="alert">{{ state.shortcuts.message }}</p>
    </div>
    <div v-for="group in groups" :key="group.id" class="settings-card">
      <h2>{{ group.title }}</h2>
      <p>{{ group.description }}</p>
      <div class="shortcut-list">
        <div v-for="item in group.items" :key="item.id" class="shortcut-row">
          <div class="shortcut-info">
            <span class="shortcut-label">{{ actionLabel(item.id) }}</span>
            <span v-if="item.customized" class="shortcut-badge">{{ t('settings.shortcuts.customized') }}</span>
          </div>
          <div class="shortcut-actions">
            <button
              type="button"
              class="shortcut-binding"
              :class="{ capturing: editingId === item.id, customized: item.customized }"
              :data-shortcut-id="item.id"
              :title="t('settings.shortcuts.defaultHint', { shortcut: defaultText(item) })"
              :aria-label="bindingLabel(item)"
              @click="beginCapture(item.id)"
              @keydown="onCaptureKeydown(item.id, $event)"
              @blur="onBindingBlur(item.id)"
            >
              <template v-if="editingId === item.id">
                <span class="shortcut-capture-text">{{ t('settings.shortcuts.capture') }}</span>
              </template>
              <template v-else>
                <kbd v-for="(part, index) in formatShortcutParts(item.accelerator)" :key="index">{{ part }}</kbd>
              </template>
            </button>
            <button
              v-if="item.customized"
              type="button"
              class="icon shortcut-reset-one"
              :title="t('settings.shortcuts.resetOne')"
              :aria-label="t('settings.shortcuts.resetOne')"
              @click="resetOne(item.id)"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                <path d="M3 3v5h5"/>
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.shortcut-capture-status { margin-top: 0; color: var(--green); }
.shortcut-message { margin: 10px 0 0; color: var(--danger); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.shortcut-list { display: grid; }
.shortcut-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 9px 0; border-top: 1px solid var(--line); }
.shortcut-row:first-child { border-top: 0; padding-top: 2px; }
.shortcut-row:last-child { padding-bottom: 0; }
.shortcut-info { display: flex; align-items: center; gap: 8px; min-width: 0; }
.shortcut-label { color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.5; }
.shortcut-badge {
  flex: none; padding: 1px 7px; border-radius: 999px; background: var(--subtle); color: var(--green);
  font-size: calc(10px * var(--ui-font-scale, 1)); font-weight: 600; line-height: 1.7;
}
.shortcut-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.shortcut-binding {
  display: inline-flex; align-items: center; justify-content: flex-end; gap: 4px;
  min-height: 32px; padding: 3px 5px; border: 1px solid transparent; border-radius: 8px;
  background: transparent; color: var(--text); transition: background .15s ease, border-color .15s ease;
}
.shortcut-binding:hover { background: var(--hover); border-color: var(--line); }
.shortcut-binding:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.shortcut-binding kbd {
  display: inline-grid; place-items: center; min-width: 24px; height: 24px; padding: 0 7px;
  border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 6px;
  background: var(--surface); color: var(--text);
  font-family: inherit; font-size: calc(11px * var(--ui-font-scale, 1)); font-weight: 600; line-height: 1;
  font-variant-numeric: tabular-nums;
}
.shortcut-binding.customized kbd { border-color: var(--shortcut-border); color: var(--green); background: var(--subtle); }
.shortcut-binding.capturing {
  justify-content: center; min-width: 176px; padding: 6px 12px;
  border: 1px dashed var(--focus-strong); background: var(--subtle); color: var(--green);
}
.shortcut-capture-text { font-size: calc(12px * var(--ui-font-scale, 1)); font-weight: 600; }
.shortcut-reset-one {
  display: grid; place-items: center; width: 28px; height: 28px; border-radius: 6px; color: var(--muted);
  transition: background .15s ease, color .15s ease;
}
.shortcut-reset-one:hover { background: var(--hover); color: var(--green); }
.shortcut-reset-one .lucide-icon { width: 14px; height: 14px; stroke-width: 1.9; }
@media (max-width: 560px) {
  .shortcut-row { align-items: flex-start; }
  .shortcut-actions { flex-wrap: wrap; justify-content: flex-end; }
}
@media (prefers-reduced-motion: reduce) {
  .shortcut-binding, .shortcut-reset-one { transition: none; }
}
</style>
