<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, useId } from 'vue';

const props = withDefaults(defineProps<{
  title: string;
  message: string;
  subject?: string;
  meta?: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  contained?: boolean;
  busy?: boolean;
}>(), {
  subject: '',
  meta: '',
  danger: true,
  contained: false,
  busy: false,
});

const emit = defineEmits<{ confirm: []; cancel: [] }>();

const uid = useId();
const titleId = `confirm-title-${uid}`;
const descId = `confirm-desc-${uid}`;
const cancelRef = ref<HTMLButtonElement>();
const confirmRef = ref<HTMLButtonElement>();
let previousFocus: HTMLElement | null = null;

function close(): void {
  if (props.busy) return;
  emit('cancel');
}

function confirm(): void {
  if (props.busy) return;
  emit('confirm');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    close();
    return;
  }
  if (event.key !== 'Tab') return;
  const cancel = cancelRef.value;
  const accept = confirmRef.value;
  if (!cancel || !accept) return;
  event.preventDefault();
  if (document.activeElement === cancel) accept.focus();
  else cancel.focus();
}

onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.addEventListener('keydown', onKeydown, true);
  void nextTick(() => cancelRef.value?.focus());
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true);
  if (previousFocus?.isConnected) previousFocus.focus();
});
</script>

<template>
  <div class="confirm-overlay" :class="{ 'is-contained': contained }" @mousedown.self="close">
    <div class="confirm-dialog" role="alertdialog" aria-modal="true" :aria-labelledby="titleId" :aria-describedby="descId">
      <div class="confirm-head">
        <span class="confirm-icon" aria-hidden="true">
          <svg class="lucide-icon" viewBox="0 0 24 24"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/></svg>
        </span>
        <h2 :id="titleId" class="confirm-title">{{ title }}</h2>
      </div>
      <p :id="descId" class="confirm-message">{{ message }}</p>
      <div v-if="subject" class="confirm-subject">
        <span class="confirm-subject-name">{{ subject }}</span>
        <span v-if="meta" class="confirm-subject-meta">{{ meta }}</span>
      </div>
      <div class="confirm-actions">
        <button
          ref="cancelRef"
          type="button"
          class="confirm-btn is-cancel"
          :title="cancelLabel"
          :aria-label="cancelLabel"
          :disabled="busy"
          @click="close"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
        <button
          ref="confirmRef"
          type="button"
          class="confirm-btn"
          :class="danger ? 'is-danger' : 'is-confirm'"
          :title="confirmLabel"
          :aria-label="confirmLabel"
          :disabled="busy"
          @click="confirm"
        >
          <svg v-if="danger" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  padding: 16px;
  background: light-dark(rgba(25, 33, 27, .32), rgba(0, 0, 0, .55));
  animation: confirm-fade .14s ease-out;
}
.confirm-overlay.is-contained { position: absolute; z-index: 20; padding: 12px; }
.confirm-dialog {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(100%, 320px);
  max-width: 100%;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 16px 40px light-dark(rgba(29, 40, 32, .18), rgba(0, 0, 0, .45));
  animation: confirm-rise .16s ease-out;
}
.confirm-head { display: flex; align-items: center; gap: 9px; }
.confirm-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: var(--danger-bg);
  color: var(--danger);
}
.confirm-icon .lucide-icon { width: 16px; height: 16px; stroke-width: 1.9; }
.confirm-title { margin: 0; color: var(--text); font-size: calc(14px * var(--ui-font-scale, 1)); font-weight: 600; line-height: 1.4; }
.confirm-message { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.65; overflow-wrap: anywhere; }
.confirm-subject {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--input);
}
.confirm-subject-name { color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); font-weight: 600; line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.confirm-subject-meta { color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.confirm-btn {
  display: grid;
  place-items: center;
  width: 38px;
  height: 32px;
  border: 1px solid var(--line);
  border-radius: 9px;
  transition: background .15s ease, color .15s ease, border-color .15s ease;
}
.confirm-btn .lucide-icon { width: 16px; height: 16px; stroke-width: 1.9; }
.confirm-btn.is-cancel { background: var(--surface); color: var(--muted); }
.confirm-btn.is-cancel:not(:disabled):hover { background: var(--hover); color: var(--text); }
.confirm-btn.is-danger { border-color: transparent; background: var(--danger-bg); color: var(--danger); }
.confirm-btn.is-danger:not(:disabled):hover { background: color-mix(in srgb, var(--danger) 20%, var(--danger-bg)); }
.confirm-btn.is-confirm { border-color: transparent; background: var(--primary); color: #fff; }
.confirm-btn.is-confirm:not(:disabled):hover { background: var(--primary-hover); }
@keyframes confirm-fade { from { opacity: 0; } }
@keyframes confirm-rise { from { opacity: 0; transform: translateY(6px) scale(.98); } }
@media (prefers-reduced-motion: reduce) {
  .confirm-overlay, .confirm-dialog { animation: none; }
  .confirm-btn { transition: none; }
}
</style>
