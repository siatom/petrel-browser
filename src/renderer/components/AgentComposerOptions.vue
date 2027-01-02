<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  bridge,
  type AgentModelOption,
  type AgentPolicyMode,
  type AgentRuntimeMode,
  type AgentState,
} from '../api/bridge';
import { RUNTIME_MODES, normalizeRuntimeMode } from '../agent/runtimeMode';
import { openSettings } from '../store/browser';
import { t } from '../i18n';

const props = withDefaults(defineProps<{
  runtimeMode: AgentRuntimeMode;
  policyMode: AgentPolicyMode;
  models: AgentModelOption[];
  selection: { providerId: string; model: string } | null;
  disabled?: boolean;
}>(), { disabled: false });

const emit = defineEmits<{
  (event: 'state', state: AgentState): void;
  (event: 'error', message: string): void;
}>();

const POLICY_MODES: readonly AgentPolicyMode[] = ['strict', 'standard'];
type BusyKind = '' | 'runtime' | 'policy' | 'model';
type MenuKind = BusyKind;

const busy = ref<BusyKind>('');
const openMenu = ref<MenuKind>('');
const menuStyle = ref<Record<string, string>>({ visibility: 'hidden' });

const runtimeRef = ref<HTMLButtonElement>();
const policyRef = ref<HTMLButtonElement>();
const modelRef = ref<HTMLButtonElement>();
const menuRef = ref<HTMLDivElement>();

const runtimeModes = RUNTIME_MODES;
const policyModes = POLICY_MODES;
const currentRuntime = computed(() => normalizeRuntimeMode(props.runtimeMode));
const currentPolicy = computed<AgentPolicyMode>(() => props.policyMode === 'standard' ? 'standard' : 'strict');
const runtimeLabel = computed(() => t('agent.policy.short.' + currentRuntime.value));
const policyLabel = computed(() => t('agent.policy.short.' + currentPolicy.value));

const modelGroups = computed(() => {
  const groups: { providerId: string; providerName: string; models: string[] }[] = [];
  for (const item of props.models) {
    let group = groups.find(entry => entry.providerId === item.providerId);
    if (!group) {
      group = { providerId: item.providerId, providerName: item.providerName || item.providerId, models: [] };
      groups.push(group);
    }
    if (!group.models.includes(item.model)) group.models.push(item.model);
  }
  return groups;
});

const currentModel = computed<AgentModelOption | null>(() => {
  const selection = props.selection;
  if (!selection) return null;
  return props.models.find(item => item.providerId === selection.providerId && item.model === selection.model) ?? null;
});

const modelLabel = computed(() => currentModel.value?.model || currentModel.value?.providerName || props.selection?.model || '');
const modelTitle = computed(() => {
  const model = currentModel.value;
  if (model) return model.providerName ? `${model.providerName} · ${model.model}` : model.model;
  return modelLabel.value || t('agent.noModel');
});

const menuHeading = computed(() => {
  if (openMenu.value === 'runtime') return t('agent.security.runtimeMode.title');
  if (openMenu.value === 'policy') return t('settings.agentSecurity.mode.section');
  if (openMenu.value === 'model') return t('agent.model');
  return '';
});

function triggerFor(kind: MenuKind): HTMLButtonElement | undefined {
  if (kind === 'runtime') return runtimeRef.value;
  if (kind === 'policy') return policyRef.value;
  if (kind === 'model') return modelRef.value;
  return undefined;
}

function positionMenu(): void {
  const kind = openMenu.value;
  const trigger = triggerFor(kind);
  const menu = menuRef.value;
  if (!kind || !trigger || !menu) return;
  const rect = trigger.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const gap = 6;
  const margin = 8;
  let top = rect.top - menuRect.height - gap;
  if (top < margin) top = rect.bottom + gap;
  if (top + menuRect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - margin - menuRect.height);
  }
  let left = rect.left;
  if (left + menuRect.width > window.innerWidth - margin) {
    left = window.innerWidth - margin - menuRect.width;
  }
  left = Math.max(margin, left);
  menuStyle.value = {
    left: Math.round(left) + 'px',
    top: Math.round(Math.max(margin, top)) + 'px',
    visibility: 'visible',
  };
}

function closeMenu(restoreFocus = false): void {
  const kind = openMenu.value;
  if (!kind) return;
  openMenu.value = '';
  menuStyle.value = { visibility: 'hidden' };
  if (restoreFocus) void nextTick(() => triggerFor(kind)?.focus());
}

function focusMenuOption(): void {
  const menu = menuRef.value;
  if (!menu) return;
  const selected = menu.querySelector<HTMLButtonElement>('.agent-menu-item.is-selected');
  const first = menu.querySelector<HTMLButtonElement>('.agent-menu-item');
  (selected ?? first)?.focus();
}

async function openMenuKind(kind: Exclude<MenuKind, ''>): Promise<void> {
  if (busy.value || props.disabled) return;
  if (openMenu.value === kind) return;
  openMenu.value = kind;
  menuStyle.value = { visibility: 'hidden' };
  await nextTick();
  positionMenu();
  focusMenuOption();
}

function toggleMenu(kind: Exclude<MenuKind, ''>): void {
  if (busy.value || props.disabled) return;
  if (openMenu.value === kind) {
    closeMenu(true);
    return;
  }
  void openMenuKind(kind);
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!openMenu.value) return;
  const target = event.target as Node | null;
  if (!target) return;
  if (menuRef.value?.contains(target)) return;
  if (runtimeRef.value?.contains(target) || policyRef.value?.contains(target) || modelRef.value?.contains(target)) return;
  closeMenu();
}

function onWindowResize(): void {
  if (openMenu.value) closeMenu();
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && openMenu.value) {
    event.preventDefault();
    closeMenu(true);
  }
}

// 菜单内方向键 / Home / End 在选项间移动焦点，Escape 关闭并回到触发按钮，Tab 关闭后交还焦点顺序。
function onMenuKeydown(event: KeyboardEvent): void {
  const menu = menuRef.value;
  if (!menu) return;
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.agent-menu-item:not(:disabled)'));
  if (!items.length) return;
  const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    items[(activeIndex + 1) % items.length].focus();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    items[(activeIndex - 1 + items.length) % items.length].focus();
  } else if (event.key === 'Home') {
    event.preventDefault();
    items[0].focus();
  } else if (event.key === 'End') {
    event.preventDefault();
    items[items.length - 1].focus();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeMenu(true);
  } else if (event.key === 'Tab') {
    closeMenu();
  }
}

async function apply(kind: Exclude<BusyKind, ''>, action: string, value: unknown): Promise<boolean> {
  if (busy.value || props.disabled) return false;
  busy.value = kind;
  try {
    const result = await bridge.manageAgent(action, value);
    if (result.error) {
      emit('error', result.error);
      return false;
    }
    if (result.state) emit('state', result.state);
    return true;
  } catch {
    emit('error', t('common.actionFailed'));
    return false;
  } finally {
    busy.value = '';
  }
}

function chooseRuntime(mode: AgentRuntimeMode): void {
  closeMenu(true);
  if (mode === currentRuntime.value) return;
  void apply('runtime', 'set-runtime-mode', mode);
}

function choosePolicy(mode: AgentPolicyMode): void {
  closeMenu(true);
  if (mode === currentPolicy.value) return;
  void apply('policy', 'set-policy-mode', { mode });
}

function chooseModel(providerId: string, model: string): void {
  closeMenu(true);
  if (providerId === props.selection?.providerId && model === props.selection?.model) return;
  void apply('model', 'select-model', { providerId, model });
}

function configureModel(): void {
  openSettings('ai');
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onDocumentKeydown);
  window.addEventListener('resize', onWindowResize);
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true);
  document.removeEventListener('keydown', onDocumentKeydown);
  window.removeEventListener('resize', onWindowResize);
});
</script>

<template>
  <div class="agent-options" role="group" :aria-label="t('agent.composer.options')">
    <button
      ref="runtimeRef"
      type="button"
      class="agent-option is-runtime"
      :class="{ 'is-open': openMenu === 'runtime', 'is-busy': busy === 'runtime' }"
      :title="t('agent.composer.runtimeTitle', { mode: runtimeLabel })"
      :aria-label="t('agent.composer.runtimeTitle', { mode: runtimeLabel })"
      aria-haspopup="listbox"
      :aria-expanded="openMenu === 'runtime'"
      :disabled="disabled || busy !== ''"
      @click="toggleMenu('runtime')"
      @keydown.down.prevent="openMenuKind('runtime')"
      @keydown.up.prevent="openMenuKind('runtime')"
    >
      <span class="agent-option-icon" aria-hidden="true">
        <svg v-if="currentRuntime === 'readonly'" class="lucide-icon" viewBox="0 0 24 24"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>
        <svg v-else-if="currentRuntime === 'standard'" class="lucide-icon" viewBox="0 0 24 24"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>
        <svg v-else class="lucide-icon" viewBox="0 0 24 24"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/></svg>
      </span>
      <span class="agent-option-kind">{{ t('agent.composer.runtime') }}</span>
      <span class="agent-option-value">{{ runtimeLabel }}</span>
      <svg class="lucide-icon agent-option-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>
    <button
      ref="policyRef"
      type="button"
      class="agent-option is-policy"
      :class="{ 'is-open': openMenu === 'policy', 'is-busy': busy === 'policy' }"
      :title="t('agent.composer.policyTitle', { mode: policyLabel })"
      :aria-label="t('agent.composer.policyTitle', { mode: policyLabel })"
      aria-haspopup="listbox"
      :aria-expanded="openMenu === 'policy'"
      :disabled="disabled || busy !== ''"
      @click="toggleMenu('policy')"
      @keydown.down.prevent="openMenuKind('policy')"
      @keydown.up.prevent="openMenuKind('policy')"
    >
      <span class="agent-option-icon" aria-hidden="true">
        <svg class="lucide-icon" viewBox="0 0 24 24"><path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/></svg>
      </span>
      <span class="agent-option-kind">{{ t('agent.composer.policy') }}</span>
      <span class="agent-option-value">{{ policyLabel }}</span>
      <svg class="lucide-icon agent-option-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>
    <button
      v-if="models.length"
      ref="modelRef"
      type="button"
      class="agent-option is-model"
      :class="{ 'is-open': openMenu === 'model', 'is-busy': busy === 'model' }"
      :title="t('agent.composer.modelTitle', { model: modelTitle })"
      :aria-label="t('agent.composer.modelTitle', { model: modelTitle })"
      aria-haspopup="listbox"
      :aria-expanded="openMenu === 'model'"
      :disabled="disabled || busy !== ''"
      @click="toggleMenu('model')"
      @keydown.down.prevent="openMenuKind('model')"
      @keydown.up.prevent="openMenuKind('model')"
    >
      <span class="agent-option-icon" aria-hidden="true">
        <svg class="lucide-icon" viewBox="0 0 24 24"><rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/></svg>
      </span>
      <span class="agent-option-kind">{{ t('agent.composer.model') }}</span>
      <span class="agent-option-value">{{ modelLabel }}</span>
      <svg class="lucide-icon agent-option-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </button>
    <button
      v-else
      type="button"
      class="agent-option is-model is-empty"
      :title="t('agent.configureModel')"
      :disabled="disabled"
      @click="configureModel"
    >
      <span class="agent-option-icon" aria-hidden="true">
        <svg class="lucide-icon" viewBox="0 0 24 24"><rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/></svg>
      </span>
      <span class="agent-option-kind">{{ t('agent.composer.model') }}</span>
      <span class="agent-option-empty">{{ t('agent.noModel') }}</span>
    </button>
    <slot name="trailing" />
  </div>
  <Teleport to="body">
    <div
      v-if="openMenu"
      ref="menuRef"
      class="agent-menu"
      :class="'is-' + openMenu"
      :data-runtime="props.runtimeMode"
      role="listbox"
      :aria-label="menuHeading"
      :style="menuStyle"
      @keydown="onMenuKeydown"
    >
      <div class="agent-menu-head">{{ menuHeading }}</div>
      <template v-if="openMenu === 'runtime'">
        <button
          v-for="mode in runtimeModes"
          :key="mode"
          type="button"
          class="agent-menu-item"
          :class="{ 'is-selected': mode === currentRuntime }"
          role="option"
          :aria-selected="mode === currentRuntime"
          @click="chooseRuntime(mode)"
        >
          <span class="agent-menu-icon" aria-hidden="true">
            <svg v-if="mode === 'readonly'" class="lucide-icon" viewBox="0 0 24 24"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>
            <svg v-else-if="mode === 'standard'" class="lucide-icon" viewBox="0 0 24 24"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>
            <svg v-else class="lucide-icon" viewBox="0 0 24 24"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/></svg>
          </span>
          <span class="agent-menu-copy">
            <span class="agent-menu-label">{{ t('agent.policy.short.' + mode) }}</span>
            <small>{{ t('agent.composer.runtimeHint.' + mode) }}</small>
          </span>
        </button>
      </template>
      <template v-else-if="openMenu === 'policy'">
        <button
          v-for="mode in policyModes"
          :key="mode"
          type="button"
          class="agent-menu-item"
          :class="{ 'is-selected': mode === currentPolicy }"
          role="option"
          :aria-selected="mode === currentPolicy"
          @click="choosePolicy(mode)"
        >
          <span class="agent-menu-copy">
            <span class="agent-menu-label">{{ t('agent.policy.short.' + mode) }}</span>
            <small>{{ t('agent.composer.policyHint.' + mode) }}</small>
          </span>
        </button>
      </template>
      <template v-else-if="openMenu === 'model'">
        <div v-for="group in modelGroups" :key="group.providerId" class="agent-menu-group">
          <div class="agent-menu-group-title">{{ group.providerName }}</div>
          <button
            v-for="model in group.models"
            :key="model"
            type="button"
            class="agent-menu-item is-plain"
            :class="{ 'is-selected': group.providerId === selection?.providerId && model === selection?.model }"
            role="option"
            :aria-selected="group.providerId === selection?.providerId && model === selection?.model"
            :title="model"
            @click="chooseModel(group.providerId, model)"
          >
            <span class="agent-menu-copy">
              <span class="agent-menu-label">{{ model }}</span>
            </span>
          </button>
        </div>
      </template>
    </div>
  </Teleport>
</template>

<style scoped>
.agent-options {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.agent-option {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 1 auto;
  min-width: 0;
  height: 32px;
  padding: 0 20px 0 8px;
  border: 1px solid color-mix(in srgb, var(--agent-mode-color, var(--green)) 24%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--agent-mode-color, var(--green)) 8%, var(--surface));
  color: color-mix(in srgb, var(--agent-mode-color, var(--green)) 70%, var(--muted));
  font-size: calc(12px * var(--ui-font-scale, 1));
  line-height: 1;
  white-space: nowrap;
  transition: background .15s ease, border-color .15s ease, color .15s ease, box-shadow .15s ease;
}
.agent-option:hover {
  background: color-mix(in srgb, var(--agent-mode-color, var(--green)) 14%, var(--surface));
  color: var(--text);
}
.agent-option:focus-visible {
  border-color: color-mix(in srgb, var(--agent-mode-color, var(--green)) 60%, transparent);
  outline: 2px solid var(--focus-strong);
  outline-offset: 1px;
}
.agent-option.is-open {
  border-color: color-mix(in srgb, var(--agent-mode-color, var(--green)) 60%, transparent);
  background: color-mix(in srgb, var(--agent-mode-color, var(--green)) 14%, var(--surface));
  color: var(--text);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--agent-mode-color, var(--green)) 12%, transparent);
}
.agent-option.is-busy { opacity: .65; }
.agent-option:disabled { cursor: default; }
.agent-option.is-model {
  flex: 0 1 auto;
  max-width: 100%;
}
.agent-option.is-empty {
  padding-right: 8px;
  cursor: pointer;
  color: var(--agent-mode-color, var(--green));
}
.agent-option-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 13px;
  height: 13px;
  color: var(--agent-mode-color, var(--green));
}
.agent-option-icon .lucide-icon {
  width: 13px;
  height: 13px;
  stroke-width: 1.9;
}
.agent-option-kind {
  flex: none;
  color: color-mix(in srgb, var(--agent-mode-color, var(--green)) 60%, var(--muted));
  font-weight: 500;
}
/* 侧栏较窄时隐藏类别文字，避免字号增大后选择框挤成多行。 */
@container (max-width: 340px) {
  .agent-option-kind { display: none; }
}
.agent-option-value {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  color: color-mix(in srgb, var(--agent-mode-color, var(--green)) 55%, var(--text));
  font-weight: 600;
}
.agent-option.is-model .agent-option-value {
  flex: 0 1 auto;
  max-width: 96px;
}
.agent-option-chevron {
  position: absolute;
  top: 50%;
  right: 7px;
  width: 9px;
  height: 9px;
  color: var(--muted);
  pointer-events: none;
  transform: translateY(-50%);
  transition: transform .15s ease;
}
.agent-option.is-open .agent-option-chevron {
  transform: translateY(-50%) rotate(180deg);
}
.agent-option-empty {
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--agent-mode-color, var(--green));
  font-weight: 600;
}
.agent-option.is-empty:hover .agent-option-empty {
  text-decoration: underline;
}
.agent-menu {
  position: fixed;
  z-index: 200;
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 280px;
  max-width: calc(100vw - 16px);
  max-height: min(360px, calc(100vh - 16px));
  padding: 6px;
  overflow-y: auto;
  border: 1px solid color-mix(in srgb, var(--agent-mode-color, var(--green)) 26%, var(--line));
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 16px 40px -12px color-mix(in srgb, #000 36%, transparent), 0 3px 10px -4px color-mix(in srgb, #000 20%, transparent);
  scrollbar-width: thin;
  scrollbar-color: var(--line) transparent;
  animation: agent-menu-in .12s ease-out;
}
.agent-menu.is-policy {
  width: 310px;
}
.agent-menu-head {
  flex: none;
  padding: 5px 9px 4px;
  color: var(--muted);
  font-size: calc(10px * var(--ui-font-scale, 1));
  font-weight: 600;
  letter-spacing: .04em;
}
.agent-menu-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.agent-menu-group + .agent-menu-group {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid color-mix(in srgb, var(--line) 70%, transparent);
}
.agent-menu-group-title {
  padding: 5px 9px 3px;
  color: var(--muted);
  font-size: calc(10px * var(--ui-font-scale, 1));
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-menu-item {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  width: 100%;
  flex: none;
  padding: 7px 10px;
  border-radius: 9px;
  text-align: left;
  color: var(--text);
  transition: background .12s ease;
}
.agent-menu-item:hover,
.agent-menu-item:focus-visible {
  outline: none;
  background: color-mix(in srgb, var(--agent-mode-color, var(--green)) 10%, var(--surface));
}
.agent-menu-item.is-selected {
  background: color-mix(in srgb, var(--agent-mode-color, var(--green)) 13%, var(--surface));
}
.agent-menu-icon .lucide-icon {
  width: 14px;
  height: 14px;
  stroke-width: 2;
}
.agent-menu-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 16px;
  height: 17px;
  color: var(--agent-mode-color, var(--green));
}
.agent-menu-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.agent-menu-label {
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text);
  font-size: calc(12px * var(--ui-font-scale, 1));
  font-weight: 600;
  line-height: 1.4;
}
.agent-menu-item.is-selected .agent-menu-label {
  color: color-mix(in srgb, var(--agent-mode-color, var(--green)) 65%, var(--text));
}
.agent-menu-copy small {
  color: var(--muted);
  font-size: calc(10.5px * var(--ui-font-scale, 1));
  line-height: 1.5;
}
.agent-menu-group .agent-menu-item {
  padding-left: 24px;
}
.agent-menu-item.is-plain .agent-menu-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@keyframes agent-menu-in {
  from { opacity: 0; transform: translateY(4px) scale(.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .agent-option,
  .agent-option-chevron { transition: none; }
  .agent-menu { animation: none; }
}
</style>
