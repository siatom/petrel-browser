<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  bridge,
  type AgentAuditEntry,
  type AgentAuditExport,
  type AgentAuditPage,
  type AgentAuditStats,
  type AgentPolicyContract,
  type AgentPolicyMode,
  type AgentPolicySettings,
  type AgentPolicyState,
  type AgentRuntimeMode,
  type AgentSiteRule,
  type AgentState,
} from '../../api/bridge';
import { RUNTIME_MODES, isRuntimeMode, normalizeRuntimeMode } from '../../agent/runtimeMode';
import { openSettings } from '../../store/browser';
import ConfirmDialog from '../ConfirmDialog.vue';
import { language, t } from '../../i18n';

const props = defineProps<{ active: boolean }>();

// 审计日志单页条数与主进程 audit-query 的 limit 上限（500）保持一致的下界。
const PAGE_SIZE = 50;
const DECISIONS = ['allow', 'confirm', 'deny', 'redact', 'allowed', 'denied'] as const;
type RangeKey = 'all' | 'hour' | 'day' | 'week';
const RANGE_KEYS: RangeKey[] = ['all', 'hour', 'day', 'week'];
const RANGE_MS: Record<RangeKey, number> = { all: 0, hour: 3600_000, day: 24 * 3600_000, week: 7 * 24 * 3600_000 };
type DialogKind = 'clearSites' | 'clearAudit' | 'reset';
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
const agentState = ref<AgentState | null>(null);
const loading = ref(false);
const ready = ref(false);
const loadError = ref('');
const status = ref('');
const statusKind = ref<StatusKind>('');
// 正在进行的策略写操作标识（空串表示空闲），用于禁用控件避免并发写盘。
const busy = ref('');
const budgetInput = ref('');
const delayInput = ref('');
const samplesInput = ref('');
const dialog = ref<DialogKind | null>(null);

const audit = reactive({ items: [] as AgentAuditEntry[], total: 0, loading: false });
const auditFilter = reactive({ tool: '', decision: '', range: 'all' as RangeKey });
const auditStats = ref<AgentAuditStats | null>(null);
const auditMessage = ref('');
let revision = 0;
let auditRevision = 0;
let unsubscribeAgent: (() => void) | undefined;

function translateOptional(key: string, fallback: string): string {
  const text = t(key);
  return text === key ? fallback : text;
}

function modeLabel(mode: string): string { return translateOptional('agent.policy.mode.' + mode, mode); }
function modeHint(mode: string): string { return translateOptional('settings.agentSecurity.mode.' + mode + 'Hint', ''); }
function runtimeModeHint(mode: string): string { return translateOptional('agent.security.runtimeMode.' + mode, mode); }
function categoryLabel(category: string): string { return translateOptional('agent.confirm.category.' + category, category); }
function decisionLabel(decision: string): string { return translateOptional('settings.agentSecurity.decision.' + decision, decision); }
function outcomeLabel(outcome: string): string { return translateOptional('settings.agentSecurity.outcome.' + outcome, outcome); }
function kindLabel(kind: string): string { return translateOptional('settings.agentSecurity.audit.kind.' + kind, kind); }
function riskLabel(risk: string): string { return translateOptional('agent.policy.risk.' + risk, risk); }
function egressLabel(level: string): string { return translateOptional('agent.policy.egress.' + level, level); }
function rangeLabel(range: RangeKey): string { return translateOptional('settings.agentSecurity.audit.range.' + range, range); }

function formatTimestamp(ts: number): string {
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  try {
    return date.toLocaleString(language.value === 'en-US' ? 'en-US' : 'zh-CN', {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
  } catch {
    return date.toISOString();
  }
}

function isoTime(ts: number): string {
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function tokenText(tokens: AgentAuditEntry['tokens']): string {
  if (!tokens) return '';
  const input = typeof tokens.input === 'number' ? tokens.input : 0;
  const output = typeof tokens.output === 'number' ? tokens.output : 0;
  return '↑ ' + input + ' · ↓ ' + output;
}

function entryMeta(entry: AgentAuditEntry): string[] {
  const items: string[] = [];
  if (entry.tool) items.push(entry.tool);
  if (entry.origin) items.push(entry.origin);
  if (entry.risk) items.push(riskLabel(entry.risk));
  if (entry.egressLevel) items.push(egressLabel(entry.egressLevel));
  if (entry.categories && entry.categories.length) {
    items.push(entry.categories.map(category => categoryLabel(category)).join(t('common.listSeparator')));
  }
  if (entry.tokens) items.push(tokenText(entry.tokens));
  if (typeof entry.durationMs === 'number') items.push(entry.durationMs + ' ms');
  return items;
}

function toPolicyState(value: unknown): AgentPolicyState | null {
  return value && typeof value === 'object' ? value as AgentPolicyState : null;
}

function auditError(value: unknown): string {
  if (value && typeof value === 'object' && 'error' in value) {
    const error = (value as { error?: unknown }).error;
    if (typeof error === 'string' && error) return error;
  }
  return '';
}

function setStatus(text: string, kind: 'success' | 'error'): void {
  status.value = text;
  statusKind.value = kind;
}

function clearStatus(): void {
  status.value = '';
  statusKind.value = '';
}

function applySettings(next: AgentPolicySettings, syncDrafts = false): void {
  settings.value = next;
  if (!syncDrafts) return;
  budgetInput.value = String(next.budgets.taskMaxInputTokens);
  delayInput.value = String(next.degrade.eventLoopDelaySustainedMs);
  samplesInput.value = String(next.degrade.sustainedSamples);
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

const budgetUsage = computed(() => {
  const task = agentState.value?.budget?.task;
  const max = settings.value?.budgets?.taskMaxInputTokens;
  if (!task || typeof max !== 'number') return '';
  return t('settings.agentSecurity.budget.usage', { used: task.used, max });
});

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
  if (dialog.value === 'clearAudit') {
    return {
      title: t('settings.agentSecurity.audit.clearTitle'),
      message: t('settings.agentSecurity.audit.clearMessage'),
      confirmLabel: t('settings.agentSecurity.audit.clear'),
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

function rangeFrom(range: RangeKey): number | undefined {
  const span = RANGE_MS[range];
  return span > 0 ? Date.now() - span : undefined;
}

function buildAuditFilter(): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  const tool = auditFilter.tool.trim();
  if (tool) filter.tool = tool;
  if (auditFilter.decision) filter.decision = auditFilter.decision;
  const from = rangeFrom(auditFilter.range);
  if (from !== undefined) filter.from = from;
  return filter;
}

async function loadAudit(reset: boolean): Promise<void> {
  const request = ++auditRevision;
  audit.loading = true;
  auditMessage.value = '';
  try {
    const filter = { ...buildAuditFilter(), limit: PAGE_SIZE, offset: reset ? 0 : audit.items.length };
    const result = await bridge.manageAgent('audit-query', filter);
    if (request !== auditRevision) return;
    if (result.error) {
      auditMessage.value = result.error;
      return;
    }
    const page = result.audit as AgentAuditPage | undefined;
    if (!page || !Array.isArray(page.items)) {
      auditMessage.value = t('common.actionFailed');
      return;
    }
    audit.items = reset ? page.items : [...audit.items, ...page.items];
    audit.total = typeof page.total === 'number' ? page.total : audit.items.length;
  } catch {
    if (request === auditRevision) auditMessage.value = t('common.actionFailed');
  } finally {
    if (request === auditRevision) audit.loading = false;
  }
}

async function loadStats(): Promise<void> {
  try {
    const result = await bridge.manageAgent('audit-stats');
    if (result.error) return;
    const next = (result.audit ?? result.stats) as AgentAuditStats | undefined;
    if (next && typeof next.entries === 'number') auditStats.value = next;
  } catch {
    // 统计失败不影响审计列表展示。
  }
}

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
    applySettings(result.settings, true);
    contract.value = result.contract;
    runtimePolicy.value = toPolicyState(result.policy);
    ready.value = true;
    await Promise.all([loadAudit(true), loadStats()]);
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

async function applyBudget(): Promise<void> {
  const current = settings.value;
  const bounds = contract.value?.tokenBounds;
  if (!current || !bounds || busy.value) {
    if (current) budgetInput.value = String(current.budgets.taskMaxInputTokens);
    return;
  }
  const raw = Number(budgetInput.value);
  if (!Number.isInteger(raw) || raw < bounds.min || raw > bounds.max) {
    budgetInput.value = String(current.budgets.taskMaxInputTokens);
    setStatus(t('agent.error.invalidTokenBudget', { min: bounds.min, max: bounds.max }), 'error');
    return;
  }
  if (raw === current.budgets.taskMaxInputTokens) {
    budgetInput.value = String(raw);
    return;
  }
  busy.value = 'budget';
  clearStatus();
  try {
    const result = await bridge.manageAgent('policy-set-budgets', { taskMaxInputTokens: raw });
    if (result.error) {
      budgetInput.value = String(current.budgets.taskMaxInputTokens);
      setStatus(result.error, 'error');
      return;
    }
    if (result.settings) applySettings(result.settings, true);
    if (result.policy) runtimePolicy.value = toPolicyState(result.policy);
    setStatus(t('settings.agentSecurity.saved'), 'success');
  } catch {
    budgetInput.value = String(current.budgets.taskMaxInputTokens);
    setStatus(t('common.actionFailed'), 'error');
  } finally {
    busy.value = '';
  }
}

async function runPerformance(patch: Record<string, unknown>, syncDrafts = false): Promise<boolean> {
  if (!settings.value || busy.value) return false;
  busy.value = 'performance';
  clearStatus();
  try {
    const result = await bridge.manageAgent('policy-set-performance', patch);
    if (result.error) {
      setStatus(result.error, 'error');
      return false;
    }
    if (result.settings) applySettings(result.settings, syncDrafts);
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

async function onPerfToggle(key: 'performanceFirst' | 'autoCollection', event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const next = input.checked;
  const ok = await runPerformance({ [key]: next });
  if (!ok) input.checked = !next;
}

function syncDegradeInputs(current: AgentPolicySettings): void {
  delayInput.value = String(current.degrade.eventLoopDelaySustainedMs);
  samplesInput.value = String(current.degrade.sustainedSamples);
}

async function applyDegrade(): Promise<void> {
  const current = settings.value;
  const contractValue = contract.value;
  if (!current || !contractValue || busy.value) {
    if (current) syncDegradeInputs(current);
    return;
  }
  const delayBounds = contractValue.degradeBounds.eventLoopDelaySustainedMs;
  const samplesBounds = contractValue.degradeBounds.sustainedSamples;
  const delay = Number(delayInput.value);
  const samples = Number(samplesInput.value);
  if (!Number.isInteger(delay) || delay < delayBounds.min || delay > delayBounds.max
    || !Number.isInteger(samples) || samples < samplesBounds.min || samples > samplesBounds.max) {
    syncDegradeInputs(current);
    setStatus(t('agent.error.invalidDegradeThreshold', {
      minMs: delayBounds.min, maxMs: delayBounds.max, minSamples: samplesBounds.min, maxSamples: samplesBounds.max,
    }), 'error');
    return;
  }
  if (delay === current.degrade.eventLoopDelaySustainedMs && samples === current.degrade.sustainedSamples) {
    syncDegradeInputs(current);
    return;
  }
  const ok = await runPerformance({ degrade: { eventLoopDelaySustainedMs: delay, sustainedSamples: samples } }, true);
  if (!ok) syncDegradeInputs(current);
}

function refreshAudit(): void {
  void Promise.all([loadAudit(true), loadStats()]);
}

function onFilterChange(): void {
  void loadAudit(true);
}

function loadMore(): void {
  void loadAudit(false);
}

function downloadFile(data: string, filename: string, mime: string): void {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fileStamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
}

async function exportAudit(format: 'json' | 'csv'): Promise<void> {
  if (busy.value) return;
  busy.value = 'export';
  auditMessage.value = '';
  try {
    const result = await bridge.manageAgent('audit-export', { format, filter: buildAuditFilter() });
    const failure = result.error || auditError(result.audit);
    if (failure) {
      auditMessage.value = failure;
      return;
    }
    const exported = result.audit as AgentAuditExport | undefined;
    if (!exported || typeof exported.data !== 'string') {
      auditMessage.value = t('settings.agentSecurity.audit.exportFailed');
      return;
    }
    const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
    downloadFile(exported.data, 'petrel-agent-audit-' + fileStamp() + '.' + format, mime);
  } catch {
    auditMessage.value = t('settings.agentSecurity.audit.exportFailed');
  } finally {
    if (busy.value === 'export') busy.value = '';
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
  if (kind === 'reset') {
    busy.value = 'reset';
    try {
      const result = await bridge.manageAgent('policy-reset');
      dialog.value = null;
      if (result.error) {
        setStatus(result.error, 'error');
        return;
      }
      if (result.settings) applySettings(result.settings, true);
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
  busy.value = 'clearAudit';
  try {
    const result = await bridge.manageAgent('audit-clear');
    dialog.value = null;
    const failure = result.error || auditError(result.audit);
    if (failure) {
      setStatus(failure, 'error');
      return;
    }
    audit.items = [];
    audit.total = 0;
    await Promise.all([loadAudit(true), loadStats()]);
  } catch {
    dialog.value = null;
    setStatus(t('common.actionFailed'), 'error');
  } finally {
    busy.value = '';
  }
}

watch(() => props.active, active => {
  if (active) void load();
}, { immediate: true });

onMounted(() => {
  unsubscribeAgent = bridge.onAgentState(next => {
    agentState.value = next;
  });
  void bridge.manageAgent('state').then(result => {
    if (result.state) agentState.value = result.state;
  }).catch(() => {
    // 读取海燕状态失败时仅不显示任务预算用量。
  });
});

onBeforeUnmount(() => {
  unsubscribeAgent?.();
  revision += 1;
  auditRevision += 1;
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

      <section class="settings-card" :aria-label="t('settings.agentSecurity.audit.section')">
        <div class="as-head">
          <div>
            <h2>{{ t('settings.agentSecurity.audit.section') }}</h2>
            <p>{{ t('settings.agentSecurity.audit.description') }}</p>
          </div>
          <div class="as-toolbar">
            <button
              type="button"
              class="as-icon-button"
              :disabled="audit.loading"
              :title="t('settings.agentSecurity.audit.refresh')"
              :aria-label="t('settings.agentSecurity.audit.refresh')"
              @click="refreshAudit"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>
            </button>
            <button type="button" class="as-button" :disabled="Boolean(busy)" @click="exportAudit('json')">{{ t('settings.agentSecurity.audit.exportJson') }}</button>
            <button type="button" class="as-button" :disabled="Boolean(busy)" @click="exportAudit('csv')">{{ t('settings.agentSecurity.audit.exportCsv') }}</button>
            <button type="button" class="as-button as-danger" :disabled="Boolean(busy)" @click="dialog = 'clearAudit'">{{ t('settings.agentSecurity.audit.clear') }}</button>
          </div>
        </div>
        <p class="as-audit-summary">
          <span>{{ t('settings.agentSecurity.audit.total', { total: audit.total }) }}</span>
          <span v-if="auditStats && auditStats.maxEntries">{{ t('settings.agentSecurity.audit.stats', { entries: auditStats.entries, max: auditStats.maxEntries }) }}</span>
        </p>
        <p v-if="auditStats?.storageWarning" class="as-warning" role="status">{{ auditStats.storageWarning }}</p>
        <div class="as-filters">
          <label class="as-filter">
            <span>{{ t('settings.agentSecurity.audit.toolLabel') }}</span>
            <input
              v-model="auditFilter.tool"
              type="text"
              :placeholder="t('settings.agentSecurity.audit.toolPlaceholder')"
              :aria-label="t('settings.agentSecurity.audit.toolLabel')"
              @change="onFilterChange"
            >
          </label>
          <label class="as-filter">
            <span>{{ t('settings.agentSecurity.audit.decisionLabel') }}</span>
            <select v-model="auditFilter.decision" :aria-label="t('settings.agentSecurity.audit.decisionLabel')" @change="onFilterChange">
              <option value="">{{ t('settings.agentSecurity.audit.allDecisions') }}</option>
              <option v-for="decision in DECISIONS" :key="decision" :value="decision">{{ decisionLabel(decision) }}</option>
            </select>
          </label>
          <label class="as-filter">
            <span>{{ t('settings.agentSecurity.audit.rangeLabel') }}</span>
            <select v-model="auditFilter.range" :aria-label="t('settings.agentSecurity.audit.rangeLabel')" @change="onFilterChange">
              <option v-for="range in RANGE_KEYS" :key="range" :value="range">{{ rangeLabel(range) }}</option>
            </select>
          </label>
        </div>
        <p v-if="auditMessage" class="as-status" data-state="error" role="alert">{{ auditMessage }}</p>
        <p v-if="!audit.items.length && !audit.loading" class="as-empty">{{ t('settings.agentSecurity.audit.empty') }}</p>
        <ul v-else class="as-audit-list">
          <li v-for="entry in audit.items" :key="entry.id" class="as-audit-row">
            <div class="as-audit-head">
              <span class="as-audit-kind">{{ kindLabel(entry.kind) }}</span>
              <time class="as-audit-time" :datetime="isoTime(entry.ts)">{{ formatTimestamp(entry.ts) }}</time>
              <span v-if="entry.decision" class="as-audit-badge">{{ decisionLabel(entry.decision) }}</span>
              <span v-if="entry.outcome" class="as-audit-badge" :data-outcome="entry.outcome">{{ outcomeLabel(entry.outcome) }}</span>
            </div>
            <p v-if="entry.summary" class="as-audit-text">{{ entry.summary }}</p>
            <p v-if="entry.error" class="as-audit-text as-audit-error">{{ entry.error }}</p>
            <div v-if="entryMeta(entry).length" class="as-audit-meta">
              <span v-for="item in entryMeta(entry)" :key="item" class="as-audit-chip">{{ item }}</span>
            </div>
          </li>
        </ul>
        <p v-if="audit.loading" class="as-hint" role="status">{{ t('settings.agentSecurity.loading') }}</p>
        <div v-if="audit.items.length < audit.total" class="as-more">
          <button type="button" class="as-button" :disabled="audit.loading" @click="loadMore">{{ t('settings.agentSecurity.audit.loadMore') }}</button>
        </div>
      </section>

      <section class="settings-card" :aria-label="t('settings.agentSecurity.budget.section')">
        <h2>{{ t('settings.agentSecurity.budget.section') }}</h2>
        <p>{{ t('settings.agentSecurity.budget.description') }}</p>
        <div class="as-field-row">
          <label class="as-field-label" for="agent-security-budget">{{ t('settings.agentSecurity.budget.taskMax') }}</label>
          <input
            id="agent-security-budget"
            v-model="budgetInput"
            class="as-number"
            type="number"
            inputmode="numeric"
            step="1"
            :min="contract.tokenBounds.min"
            :max="contract.tokenBounds.max"
            :disabled="Boolean(busy)"
            @change="applyBudget"
          >
        </div>
        <p class="as-hint">{{ t('settings.agentSecurity.budget.hint', { min: contract.tokenBounds.min, max: contract.tokenBounds.max, default: contract.defaultTaskMaxInputTokens }) }}</p>
        <p v-if="budgetUsage" class="as-hint">{{ budgetUsage }}</p>
      </section>

      <section class="settings-card" :aria-label="t('settings.agentSecurity.perf.section')">
        <div class="as-head">
          <div>
            <h2>{{ t('settings.agentSecurity.perf.section') }}</h2>
            <p>{{ t('settings.agentSecurity.perf.description') }}</p>
          </div>
          <button type="button" class="settings-link" @click="openSettings('performance')">{{ t('settings.agentSecurity.perf.openPerformance') }}</button>
        </div>
        <div class="as-switch-list">
          <label class="settings-switch">
            <input
              type="checkbox"
              :checked="settings.performance.performanceFirst"
              :disabled="Boolean(busy)"
              @change="onPerfToggle('performanceFirst', $event)"
            >
            <span class="settings-switch-text">
              <strong>{{ t('settings.agentSecurity.perf.performanceFirst') }}</strong>
              <span>{{ t('settings.agentSecurity.perf.performanceFirstHint') }}</span>
            </span>
          </label>
          <label class="settings-switch">
            <input
              type="checkbox"
              :checked="settings.performance.autoCollection"
              :disabled="Boolean(busy)"
              @change="onPerfToggle('autoCollection', $event)"
            >
            <span class="settings-switch-text">
              <strong>{{ t('settings.agentSecurity.perf.autoCollection') }}</strong>
              <span>{{ t('settings.agentSecurity.perf.autoCollectionHint') }}</span>
            </span>
          </label>
        </div>
        <h3 class="as-subhead">{{ t('settings.agentSecurity.perf.degradeTitle') }}</h3>
        <div class="as-field-row">
          <label class="as-field-label" for="agent-security-degrade-delay">{{ t('settings.agentSecurity.perf.degradeDelay') }}</label>
          <input
            id="agent-security-degrade-delay"
            v-model="delayInput"
            class="as-number"
            type="number"
            inputmode="numeric"
            step="1"
            :min="contract.degradeBounds.eventLoopDelaySustainedMs.min"
            :max="contract.degradeBounds.eventLoopDelaySustainedMs.max"
            :disabled="Boolean(busy)"
            @change="applyDegrade"
          >
        </div>
        <div class="as-field-row">
          <label class="as-field-label" for="agent-security-degrade-samples">{{ t('settings.agentSecurity.perf.degradeSamples') }}</label>
          <input
            id="agent-security-degrade-samples"
            v-model="samplesInput"
            class="as-number"
            type="number"
            inputmode="numeric"
            step="1"
            :min="contract.degradeBounds.sustainedSamples.min"
            :max="contract.degradeBounds.sustainedSamples.max"
            :disabled="Boolean(busy)"
            @change="applyDegrade"
          >
        </div>
        <p class="as-hint">{{ t('settings.agentSecurity.perf.degradeHint', { delay: contract.defaultDegrade.eventLoopDelaySustainedMs, samples: contract.defaultDegrade.sustainedSamples }) }}</p>
      </section>

      <section class="settings-card" :aria-label="t('settings.agentSecurity.reset.section')">
        <h2>{{ t('settings.agentSecurity.reset.section') }}</h2>
        <p>{{ t('settings.agentSecurity.reset.description') }}</p>
        <button type="button" class="as-button as-danger" :disabled="Boolean(busy)" @click="dialog = 'reset'">{{ t('settings.agentSecurity.reset.button') }}</button>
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
.settings-card h3.as-subhead { margin: 18px 0 10px; font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 600; }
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
.as-audit-summary { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 0 0 12px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; font-variant-numeric: tabular-nums; }
.as-toolbar { display: flex; flex: none; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.as-filters { display: grid; grid-template-columns: minmax(0, 1.4fr) repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
.as-filter { display: grid; gap: 6px; min-width: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.as-filter input, .as-filter select { width: 100%; min-width: 0; height: 32px; padding: 0 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); color: var(--text); font: inherit; font-size: calc(13px * var(--ui-font-scale, 1)); }
.as-filter input::placeholder { color: var(--placeholder); }
.as-filter input:focus-visible, .as-filter select:focus-visible, .as-number:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.as-audit-list { list-style: none; margin: 0; padding: 0; }
.as-audit-row { display: grid; gap: 6px; padding: 12px 0; border-top: 1px solid var(--line); }
.as-audit-row:first-child { border-top: 0; }
.as-audit-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.as-audit-kind { padding: 1px 8px; border-radius: 999px; background: var(--subtle); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.6; }
.as-audit-time { color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); font-variant-numeric: tabular-nums; }
.as-audit-badge { padding: 1px 8px; border: 1px solid var(--line); border-radius: 999px; color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.6; }
.as-audit-badge[data-outcome="error"], .as-audit-badge[data-outcome="blocked"] { color: var(--danger); }
.as-audit-text { margin: 0; font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.65; overflow-wrap: anywhere; }
.as-audit-text.as-audit-error { color: var(--danger); }
.as-audit-meta { display: flex; flex-wrap: wrap; gap: 4px 6px; }
.as-audit-chip { padding: 1px 7px; border-radius: 6px; background: var(--canvas); color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.6; overflow-wrap: anywhere; }
.as-more { display: flex; justify-content: center; margin-top: 12px; }
.as-field-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 6px 0; }
.as-field-row + .as-field-row { border-top: 1px solid var(--line); }
.as-field-label { font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 500; }
.as-number { width: 136px; height: 32px; padding: 0 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); color: inherit; font: inherit; font-size: calc(13px * var(--ui-font-scale, 1)); text-align: right; font-variant-numeric: tabular-nums; }
.as-hint { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
@media (max-width: 640px) {
  .as-mode-options, .as-filters { grid-template-columns: 1fr; }
  .as-head { flex-direction: column; align-items: stretch; }
  .as-toolbar { justify-content: flex-start; }
  .as-field-row { flex-direction: column; align-items: stretch; gap: 8px; }
  .as-number { width: 100%; text-align: left; }
}
@media (prefers-reduced-motion: reduce) { .as-mode-option, .as-icon-button { transition: none; } }
</style>
