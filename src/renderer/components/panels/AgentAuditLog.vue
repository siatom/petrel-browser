<script setup lang="ts">
import { onBeforeUnmount, reactive, ref, watch } from 'vue';
import {
  bridge,
  type AgentAuditEntry,
  type AgentAuditExport,
  type AgentAuditPage,
  type AgentAuditStats,
} from '../../api/bridge';
import ConfirmDialog from '../ConfirmDialog.vue';
import { language, t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string }>(), { idPrefix: '' });

// 审计日志单页条数与主进程 audit-query 的 limit 上限（500）保持一致的下界。
const PAGE_SIZE = 50;
const DECISIONS = ['allow', 'confirm', 'deny', 'redact', 'allowed', 'denied'] as const;
type RangeKey = 'all' | 'hour' | 'day' | 'week';
const RANGE_KEYS: RangeKey[] = ['all', 'hour', 'day', 'week'];
const RANGE_MS: Record<RangeKey, number> = { all: 0, hour: 3600_000, day: 24 * 3600_000, week: 7 * 24 * 3600_000 };

const audit = reactive({ items: [] as AgentAuditEntry[], total: 0, loading: false });
const auditFilter = reactive({ tool: '', decision: '', range: 'all' as RangeKey });
const auditStats = ref<AgentAuditStats | null>(null);
const auditMessage = ref('');
const busy = ref(false);
const confirmClear = ref(false);
let auditRevision = 0;

function translateOptional(key: string, fallback: string): string {
  const text = t(key);
  return text === key ? fallback : text;
}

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

function auditError(value: unknown): string {
  if (value && typeof value === 'object' && 'error' in value) {
    const error = (value as { error?: unknown }).error;
    if (typeof error === 'string' && error) return error;
  }
  return '';
}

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
  busy.value = true;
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
    busy.value = false;
  }
}

async function confirmClearAudit(): Promise<void> {
  if (!confirmClear.value || busy.value) return;
  busy.value = true;
  auditMessage.value = '';
  try {
    const result = await bridge.manageAgent('audit-clear');
    confirmClear.value = false;
    const failure = result.error || auditError(result.audit);
    if (failure) {
      auditMessage.value = failure;
      return;
    }
    audit.items = [];
    audit.total = 0;
    await Promise.all([loadAudit(true), loadStats()]);
  } catch {
    confirmClear.value = false;
    auditMessage.value = t('common.actionFailed');
  } finally {
    busy.value = false;
  }
}

watch(() => props.active, active => {
  if (active) refreshAudit();
}, { immediate: true });

onBeforeUnmount(() => {
  auditRevision += 1;
});
</script>

<template>
  <div class="agent-audit">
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
          <button type="button" class="as-button" :disabled="busy" @click="exportAudit('json')">{{ t('settings.agentSecurity.audit.exportJson') }}</button>
          <button type="button" class="as-button" :disabled="busy" @click="exportAudit('csv')">{{ t('settings.agentSecurity.audit.exportCsv') }}</button>
          <button type="button" class="as-button as-danger" :disabled="busy" @click="confirmClear = true">{{ t('settings.agentSecurity.audit.clear') }}</button>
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

    <ConfirmDialog
      v-if="confirmClear"
      :title="t('settings.agentSecurity.audit.clearTitle')"
      :message="t('settings.agentSecurity.audit.clearMessage')"
      :confirm-label="t('settings.agentSecurity.audit.clear')"
      :cancel-label="t('common.cancel')"
      :busy="busy"
      @confirm="confirmClearAudit"
      @cancel="confirmClear = false"
    />
  </div>
</template>

<style scoped>
.agent-audit { display: grid; gap: 0; }
.as-status { margin: 0 0 14px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--canvas); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.7; overflow-wrap: anywhere; }
.as-status[data-state="error"] { color: var(--danger); }
.as-warning { margin: 0 0 14px; padding: 9px 11px; border-radius: 7px; background: var(--warning); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.as-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; margin-bottom: 14px; }
.as-head > div { min-width: 0; }
.as-head h2 { margin: 0; }
.as-head p { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.as-button { flex: none; padding: 7px 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--subtle); color: inherit; font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.5; white-space: nowrap; }
.as-button:not(:disabled):hover { background: var(--hover); }
.as-button:disabled { cursor: default; opacity: .55; }
.as-button.as-danger:not(:disabled):hover { background: var(--danger-bg); color: var(--danger); }
.as-icon-button { display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border-radius: 7px; background: var(--subtle); color: var(--muted); transition: background .15s ease, color .15s ease; }
.as-icon-button:not(:disabled):hover { background: var(--hover); color: var(--green); }
.as-icon-button:disabled { cursor: default; opacity: .55; }
.as-icon-button .lucide-icon { width: 16px; height: 16px; }
.as-empty { margin: 0; color: var(--muted); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.8; }
.as-audit-summary { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 0 0 12px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; font-variant-numeric: tabular-nums; }
.as-toolbar { display: flex; flex: none; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.as-filters { display: grid; grid-template-columns: minmax(0, 1.4fr) repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
.as-filter { display: grid; gap: 6px; min-width: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.as-filter input, .as-filter select { width: 100%; min-width: 0; height: 32px; padding: 0 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); color: var(--text); font: inherit; font-size: calc(13px * var(--ui-font-scale, 1)); }
.as-filter input::placeholder { color: var(--placeholder); }
.as-filter input:focus-visible, .as-filter select:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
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
.as-hint { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
@media (max-width: 640px) {
  .as-filters { grid-template-columns: 1fr; }
  .as-head { flex-direction: column; align-items: stretch; }
  .as-toolbar { justify-content: flex-start; }
}
@media (prefers-reduced-motion: reduce) { .as-icon-button { transition: none; } }
</style>
