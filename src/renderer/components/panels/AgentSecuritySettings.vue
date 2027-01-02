<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  bridge,
  type AgentPolicyContract,
  type AgentPolicyMode,
  type AgentPolicySettings,
  type AgentPolicyState,
  type AgentRuntimeMode,
  type AgentSiteRule,
} from '../../api/bridge';
import { RUNTIME_MODES, isRuntimeMode, normalizeRuntimeMode } from '../../agent/runtimeMode';
import ConfirmDialog from '../ConfirmDialog.vue';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string; resetToken?: number }>(), {
  idPrefix: '',
  resetToken: 0,
});

type DialogKind = 'clearSites' | 'reset';
type StatusKind = 'success' | 'error' | '';

interface SiteRuleRow {
  origin: string;
  action: AgentSiteRule['action'];
  egress: AgentSiteRule['egress'];
  tools: { name: string; decision: string }[];
}

const settings = ref<AgentPolicySettings | null>(null);
const contract = ref<AgentPolicyContract | null>(null);
const runtimePolicy = ref<AgentPolicyState | null>(null);
const loading = ref(false);
const ready = ref(false);
const loadError = ref('');
const status = ref('');
const statusKind = ref<StatusKind>('');
// 正在进行的策略写操作标识（空串表示空闲），用于禁用控件避免并发写盘。
const busy = ref('');
const dialog = ref<DialogKind | null>(null);

let revision = 0;

function translateOptional(key: string, fallback: string): string {
  const text = t(key);
  return text === key ? fallback : text;
}

function modeLabel(mode: string): string { return translateOptional('agent.policy.mode.' + mode, mode); }
function modeHint(mode: string): string { return translateOptional('settings.agentSecurity.mode.' + mode + 'Hint', ''); }
function runtimeModeHint(mode: string): string { return translateOptional('agent.security.runtimeMode.' + mode, mode); }
function categoryLabel(category: string): string { return translateOptional('agent.confirm.category.' + category, category); }
function decisionLabel(decision: string): string { return translateOptional('settings.agentSecurity.decision.' + decision, decision); }

function toPolicyState(value: unknown): AgentPolicyState | null {
  return value && typeof value === 'object' ? value as AgentPolicyState : null;
}

function setStatus(text: string, kind: 'success' | 'error'): void {
  status.value = text;
  statusKind.value = kind;
}

function clearStatus(): void {
  status.value = '';
  statusKind.value = '';
}

function applySettings(next: AgentPolicySettings): void {
  settings.value = next;
}

const siteRuleEntries = computed<SiteRuleRow[]>(() => {
  const rules = settings.value?.siteRules ?? {};
  return Object.keys(rules).sort().map(origin => {
    const rule = rules[origin];
    const tools = Object.keys(rule?.tools ?? {}).sort().map(name => ({
      name,
      decision: String(rule.tools[name]),
    }));
    return { origin, action: rule?.action ?? null, egress: rule?.egress ?? null, tools };
  });
});

const runtimeModes = computed<AgentRuntimeMode[]>(() => {
  const list = contract.value?.runtimeModes;
  if (!Array.isArray(list)) return [...RUNTIME_MODES];
  const filtered = list.filter(isRuntimeMode);
  return filtered.length ? filtered : [...RUNTIME_MODES];
});
const currentRuntimeMode = computed<AgentRuntimeMode>(() => normalizeRuntimeMode(runtimePolicy.value?.runtimeMode));

const dialogConfig = computed<{
  title: string; message: string; confirmLabel: string; cancelLabel: string;
} | null>(() => {
  if (dialog.value === 'clearSites') {
    return {
      title: t('settings.agentSecurity.siteRules.clearTitle'),
      message: t('settings.agentSecurity.siteRules.clearMessage'),
      confirmLabel: t('settings.agentSecurity.siteRules.clear'),
      cancelLabel: t('common.cancel'),
    };
  }
  if (dialog.value === 'reset') {
    return {
      title: t('settings.agentSecurity.reset.confirmTitle'),
      message: t('settings.agentSecurity.reset.confirmMessage'),
      confirmLabel: t('settings.agentSecurity.reset.confirm'),
      cancelLabel: t('settings.agentSecurity.reset.cancel'),
    };
  }
  return null;
});

async function load(): Promise<void> {
  const request = ++revision;
  loading.value = true;
  loadError.value = '';
  ready.value = false;
  clearStatus();
  try {
    const result = await bridge.manageAgent('policy-state');
    if (request !== revision) return;
    if (result.error || !result.settings || !result.contract) {
      loadError.value = result.error || t('settings.agentSecurity.loadFailed');
      return;
    }
    applySettings(result.settings);
    contract.value = result.contract;
    runtimePolicy.value = toPolicyState(result.policy);
    ready.value = true;
  } catch {
    if (request === revision) loadError.value = t('settings.agentSecurity.loadFailed');
  } finally {
    if (request === revision) loading.value = false;
  }
}

async function setMode(mode: AgentPolicyMode): Promise<void> {
  const current = settings.value;
  if (!current || busy.value || current.mode === mode) return;
  busy.value = 'mode';
  clearStatus();
  try {
    const result = await bridge.manageAgent('set-policy-mode', { mode });
    if (result.error) {
      setStatus(result.error, 'error');
      return;
    }
    const policy = result.state?.policy;
    if (policy) {
      runtimePolicy.value = policy;
      settings.value = { ...current, mode: policy.mode };
    }
    setStatus(t('settings.agentSecurity.saved'), 'success');
  } catch {
    setStatus(t('common.actionFailed'), 'error');
  } finally {
    busy.value = '';
  }
}

async function setRuntimeMode(mode: AgentRuntimeMode): Promise<void> {
  if (busy.value || currentRuntimeMode.value === mode) return;
  busy.value = 'runtimeMode';
  clearStatus();
  try {
    const result = await bridge.manageAgent('set-runtime-mode', mode);
    if (result.error) {
      setStatus(result.error, 'error');
      return;
    }
    const next = normalizeRuntimeMode(result.runtimeMode ?? result.state?.policy?.runtimeMode ?? mode);
    const base = result.state?.policy ?? runtimePolicy.value;
    runtimePolicy.value = base
      ? { ...base, runtimeMode: next }
      : { mode: settings.value?.mode ?? 'standard', runtimeMode: next };
    setStatus(t('settings.agentSecurity.saved'), 'success');
  } catch {
    setStatus(t('common.actionFailed'), 'error');
  } finally {
    busy.value = '';
  }
}

async function toggleCategory(category: string, allowed: boolean): Promise<boolean> {
  if (!settings.value || busy.value) return false;
  busy.value = 'switches';
  clearStatus();
  try {
    const result = await bridge.manageAgent('policy-set-switches', { switches: { [category]: allowed } });
    if (result.error) {
      setStatus(result.error, 'error');
      return false;
    }
    if (result.settings) applySettings(result.settings);
    if (result.policy) runtimePolicy.value = toPolicyState(result.policy);
    setStatus(t('settings.agentSecurity.saved'), 'success');
    return true;
  } catch {
    setStatus(t('common.actionFailed'), 'error');
    return false;
  } finally {
    busy.value = '';
  }
}

async function onCategoryChange(category: string, event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const allowed = input.checked;
  const ok = await toggleCategory(category, allowed);
  if (!ok) input.checked = !allowed;
}

async function removeSiteRule(origin: string): Promise<void> {
  if (!settings.value || busy.value) return;
  busy.value = 'siteRule';
  clearStatus();
  try {
    const result = await bridge.manageAgent('policy-remove-site-rule', { origin });
    if (result.error) {
      setStatus(result.error, 'error');
      return;
    }
    if (result.settings) applySettings(result.settings);
    if (result.policy) runtimePolicy.value = toPolicyState(result.policy);
    if (result.removed !== false) setStatus(t('settings.agentSecurity.saved'), 'success');
  } catch {
    setStatus(t('common.actionFailed'), 'error');
  } finally {
    busy.value = '';
  }
}

async function confirmDialog(): Promise<void> {
  const kind = dialog.value;
  if (!kind || busy.value) return;
  clearStatus();
  if (kind === 'clearSites') {
    busy.value = 'clearSites';
    try {
      const result = await bridge.manageAgent('policy-clear-site-rules');
      dialog.value = null;
      if (result.error) {
        setStatus(result.error, 'error');
        return;
      }
      if (result.settings) applySettings(result.settings);
      if (result.policy) runtimePolicy.value = toPolicyState(result.policy);
      setStatus(t('settings.agentSecurity.saved'), 'success');
    } catch {
      dialog.value = null;
      setStatus(t('common.actionFailed'), 'error');
    } finally {
      busy.value = '';
    }
    return;
  }
  busy.value = 'reset';
  try {
    const result = await bridge.manageAgent('policy-reset');
    dialog.value = null;
    if (result.error) {
      setStatus(result.error, 'error');
      return;
    }
    if (result.settings) applySettings(result.settings);
    if (result.policy) runtimePolicy.value = toPolicyState(result.policy);
    // 运行模式保存在智能体设置中，不属于策略文件，需单独恢复为默认标准模式。
    const runtime = await bridge.manageAgent('set-runtime-mode', 'standard');
    if (runtime.error) {
      setStatus(runtime.error, 'error');
      return;
    }
    const nextRuntime = normalizeRuntimeMode(runtime.runtimeMode ?? runtime.state?.policy?.runtimeMode ?? 'standard');
    const base = runtime.state?.policy ?? runtimePolicy.value;
    runtimePolicy.value = base
      ? { ...base, runtimeMode: nextRuntime }
      : { mode: settings.value?.mode ?? 'standard', runtimeMode: nextRuntime };
    setStatus(t('settings.agentSecurity.saved'), 'success');
  } catch {
    dialog.value = null;
    setStatus(t('common.actionFailed'), 'error');
  } finally {
    busy.value = '';
  }
}

// 设置页右上角「恢复默认」按钮触发（仅在本页签激活时响应）：先弹出二次确认，确认后再恢复默认策略。
function resetDefaults(): void {
  if (!ready.value || busy.value) return;
  dialog.value = 'reset';
}

watch(() => props.resetToken, () => {
  if (props.active) resetDefaults();
});

watch(() => props.active, active => {
  if (active) void load();
}, { immediate: true });

onBeforeUnmount(() => {
  revision += 1;
});
</script>

<template>
  <div class="agent-security">
    <p v-if="loading && !ready" class="as-status" role="status">{{ t('settings.agentSecurity.loading') }}</p>
    <div v-else-if="loadError" class="as-retry" role="alert">
      <p class="as-status" data-state="error">{{ loadError }}</p>
      <button type="button" class="settings-link" @click="load">{{ t('settings.agentSecurity.loadFailed') }}</button>
    </div>
    <template v-else-if="ready && settings && contract">
      <p v-if="status" class="as-status" role="status" :data-state="statusKind">{{ status }}</p>
      <p v-if="runtimePolicy?.warning" class="as-warning" role="status">{{ runtimePolicy.warning }}</p>

      <section class="settings-card" :aria-label="t('agent.security.runtimeMode.title')">
        <h2>{{ t('agent.security.runtimeMode.title') }}</h2>
        <p>{{ t('agent.security.runtimeMode.description') }}</p>
        <div class="as-mode-options as-runtime-options" role="radiogroup" :aria-label="t('agent.security.runtimeMode.title')">
          <button
            v-for="mode in runtimeModes"
            :key="mode"
            type="button"
            role="radio"
            class="as-mode-option"
            :class="{ 'is-active': currentRuntimeMode === mode }"
            :aria-checked="currentRuntimeMode === mode"
            :disabled="Boolean(busy)"
            @click="setRuntimeMode(mode)"
          >
            <span class="as-mode-title">{{ modeLabel(mode) }}</span>
            <span class="as-mode-hint">{{ runtimeModeHint(mode) }}</span>
          </button>
        </div>
      </section>

      <section class="settings-card" :aria-label="t('settings.agentSecurity.mode.section')">
        <h2>{{ t('settings.agentSecurity.mode.section') }}</h2>
        <p>{{ t('settings.agentSecurity.mode.description') }}</p>
        <div class="as-mode-options" role="radiogroup" :aria-label="t('settings.agentSecurity.mode.section')">
          <button
            v-for="mode in contract.modes"
            :key="mode"
            type="button"
            role="radio"
            class="as-mode-option"
            :class="{ 'is-active': settings.mode === mode }"
            :aria-checked="settings.mode === mode"
            :disabled="Boolean(busy)"
            @click="setMode(mode)"
          >
            <span class="as-mode-title">{{ modeLabel(mode) }}</span>
            <span class="as-mode-hint">{{ modeHint(mode) }}</span>
          </button>
        </div>
      </section>

      <section class="settings-card" :aria-label="t('settings.agentSecurity.categories.section')">
        <h2>{{ t('settings.agentSecurity.categories.section') }}</h2>
        <p>{{ t('settings.agentSecurity.categories.description') }}</p>
        <div class="as-switch-list">
          <label v-for="category in contract.categories" :key="category" class="settings-switch">
            <input
              type="checkbox"
              :checked="settings.switches[category] !== false"
              :disabled="Boolean(busy)"
              :aria-label="t('settings.agentSecurity.categories.toggle', { category: categoryLabel(category) })"
              @change="onCategoryChange(category, $event)"
            >
            <span class="settings-switch-text">
              <strong>{{ categoryLabel(category) }}</strong>
              <span>{{ settings.switches[category] === false ? t('settings.agentSecurity.categories.block') : t('settings.agentSecurity.categories.allow') }}</span>
            </span>
          </label>
        </div>
      </section>

      <section class="settings-card" :aria-label="t('settings.agentSecurity.siteRules.section')">
        <div class="as-head">
          <div>
            <h2>{{ t('settings.agentSecurity.siteRules.section') }}</h2>
            <p>{{ t('settings.agentSecurity.siteRules.description') }}</p>
          </div>
          <button
            type="button"
            class="as-button as-danger"
            :disabled="Boolean(busy) || !siteRuleEntries.length"
            @click="dialog = 'clearSites'"
          >{{ t('settings.agentSecurity.siteRules.clear') }}</button>
        </div>
        <p v-if="!siteRuleEntries.length" class="as-empty">{{ t('settings.agentSecurity.siteRules.empty') }}</p>
        <ul v-else class="as-rule-list">
          <li v-for="row in siteRuleEntries" :key="row.origin" class="as-rule-row">
            <div class="as-rule-main">
              <strong class="as-rule-origin">{{ row.origin }}</strong>
              <span class="as-rule-meta">
                <span>{{ t('settings.agentSecurity.siteRules.actionLabel') }}: {{ row.action ? decisionLabel(row.action) : '—' }}</span>
                <span>{{ t('settings.agentSecurity.siteRules.egressLabel') }}: {{ row.egress ? decisionLabel(row.egress) : '—' }}</span>
                <span v-if="row.tools.length">{{ t('settings.agentSecurity.siteRules.toolsLabel') }}: {{ row.tools.map(item => item.name + ' ' + decisionLabel(item.decision)).join(t('common.listSeparator')) }}</span>
              </span>
            </div>
            <button
              type="button"
              class="as-icon-button as-remove"
              :disabled="Boolean(busy)"
              :title="t('settings.agentSecurity.siteRules.remove', { origin: row.origin })"
              :aria-label="t('settings.agentSecurity.siteRules.remove', { origin: row.origin })"
              @click="removeSiteRule(row.origin)"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
          </li>
        </ul>
      </section>
    </template>

    <ConfirmDialog
      v-if="dialogConfig"
      :title="dialogConfig.title"
      :message="dialogConfig.message"
      :confirm-label="dialogConfig.confirmLabel"
      :cancel-label="dialogConfig.cancelLabel"
      :busy="Boolean(busy)"
      @confirm="confirmDialog"
      @cancel="dialog = null"
    />
  </div>
</template>

<style scoped>
.agent-security { display: grid; gap: 0; }
.as-status { margin: 0 0 14px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--canvas); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.7; overflow-wrap: anywhere; }
.as-status[data-state="success"] { color: var(--green); }
.as-status[data-state="error"] { color: var(--danger); }
.as-retry { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
.as-retry .as-status { flex: 1; margin: 0; }
.as-warning { margin: 0 0 14px; padding: 9px 11px; border-radius: 7px; background: var(--warning); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.as-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; margin-bottom: 14px; }
.as-head > div { min-width: 0; }
.as-head h2 { margin: 0; }
.as-head p { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.as-head > .settings-link, .as-head > .as-button { flex: none; }
.as-mode-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.as-runtime-options { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.as-mode-option { display: grid; gap: 5px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); color: inherit; text-align: left; cursor: pointer; transition: border-color .15s ease, background .15s ease; }
.as-mode-option:hover:not(:disabled) { background: var(--canvas); }
.as-mode-option:disabled { cursor: default; opacity: .6; }
.as-mode-option.is-active { border-color: var(--focus-strong); background: var(--subtle); box-shadow: inset 0 0 0 1px var(--focus-strong); }
.as-mode-title { font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 600; }
.as-mode-option.is-active .as-mode-title { color: var(--green); }
.as-mode-hint { color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.65; }
.as-switch-list { display: grid; gap: 8px; }
.as-button { flex: none; padding: 7px 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--subtle); color: inherit; font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.5; white-space: nowrap; }
.as-button:not(:disabled):hover { background: var(--hover); }
.as-button:disabled { cursor: default; opacity: .55; }
.as-button.as-danger:not(:disabled):hover { background: var(--danger-bg); color: var(--danger); }
.as-icon-button { display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border-radius: 7px; background: var(--subtle); color: var(--muted); transition: background .15s ease, color .15s ease; }
.as-icon-button:not(:disabled):hover { background: var(--hover); color: var(--green); }
.as-icon-button:disabled { cursor: default; opacity: .55; }
.as-icon-button .lucide-icon { width: 16px; height: 16px; }
.as-icon-button.as-remove:not(:disabled):hover { background: var(--danger-bg); color: var(--danger); }
.as-empty { margin: 0; color: var(--muted); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.8; }
.as-rule-list { list-style: none; margin: 0; padding: 0; }
.as-rule-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 12px 0; border-top: 1px solid var(--line); }
.as-rule-row:first-child { border-top: 0; }
.as-rule-main { display: grid; gap: 5px; min-width: 0; }
.as-rule-origin { font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 600; overflow-wrap: anywhere; }
.as-rule-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; }
@media (max-width: 640px) {
  .as-mode-options { grid-template-columns: 1fr; }
  .as-head { flex-direction: column; align-items: stretch; }
}
@media (prefers-reduced-motion: reduce) { .as-mode-option, .as-icon-button { transition: none; } }
</style>
