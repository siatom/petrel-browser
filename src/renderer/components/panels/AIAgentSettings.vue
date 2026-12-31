<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { act, openSettings, state } from '../../store/browser';
import {
  bridge,
  type AgentPolicyContract,
  type AgentPolicySettings,
  type AgentState,
} from '../../api/bridge';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string; resetToken?: number }>(), {
  idPrefix: 'ai-',
  resetToken: 0,
});

// 同一窗口可能同时挂载 petrel://ai 与设置页的 AI 分类，用前缀区分元素 ID 避免冲突。
const ids = computed(() => {
  const prefix = props.idPrefix;
  return {
    agentModel: prefix + 'agent-model',
    agentPositionLabel: prefix + 'agent-position-label',
    agentMaxSteps: prefix + 'agent-max-steps',
    agentMaxStepsHint: prefix + 'agent-max-steps-hint',
    agentContextWindow: prefix + 'agent-context-window',
    agentContextWindowHint: prefix + 'agent-context-window-hint',
    agentTokenBudget: prefix + 'agent-token-budget',
    agentTokenBudgetHint: prefix + 'agent-token-budget-hint',
    agentDegradeDelay: prefix + 'agent-degrade-delay',
    agentDegradeSamples: prefix + 'agent-degrade-samples',
  };
});

const stepsError = ref('');
const stepsBusy = ref(false);
const contextError = ref('');
const contextBusy = ref(false);
const agent = ref<AgentState | null>(null);
// 「任务 Token 预算」与「性能开关」归属策略中心（policy-state / policy-set-*），统一在此加载与写回。
const policy = ref<AgentPolicySettings | null>(null);
const policyContract = ref<AgentPolicyContract | null>(null);
const policyError = ref('');
const policyBusy = ref('');
const budgetInput = ref('');
const budgetMax = ref<number | null>(null);
const budgetError = ref('');
const delayInput = ref('');
const samplesInput = ref('');
const perfStatus = ref('');
const perfStatusKind = ref<'' | 'success' | 'error'>('');

let revision = 0;
let unsubscribeAgent: (() => void) | undefined;

const agentModelValue = computed(() => agent.value?.selection
  ? `${agent.value.selection.providerId}::${agent.value.selection.model}`
  : '');

const agentModelGroups = computed(() => {
  const groups: { providerId: string; providerName: string; models: string[] }[] = [];
  for (const item of agent.value?.models ?? []) {
    let group = groups.find(entry => entry.providerId === item.providerId);
    if (!group) {
      group = { providerId: item.providerId, providerName: item.providerName, models: [] };
      groups.push(group);
    }
    group.models.push(item.model);
  }
  return groups;
});

const agentPosition = computed<'left' | 'right'>(() => state.agent?.position === 'left' ? 'left' : 'right');

const tokenBounds = computed(() => policyContract.value?.tokenBounds ?? null);

const budgetHint = computed(() => {
  const bounds = tokenBounds.value;
  const fallback = policyContract.value?.defaultTaskMaxInputTokens;
  if (!bounds || typeof fallback !== 'number') return '';
  return t('settings.agentSecurity.budget.hint', { min: bounds.min, max: bounds.max, default: fallback });
});

const budgetUsage = computed(() => {
  const task = agent.value?.budget?.task;
  const max = budgetMax.value;
  if (!task || typeof max !== 'number') return '';
  return t('settings.agentSecurity.budget.usage', { used: task.used, max });
});

const degradeHint = computed(() => {
  const contractValue = policyContract.value;
  if (!contractValue) return '';
  return t('settings.agentSecurity.perf.degradeHint', {
    delay: contractValue.defaultDegrade.eventLoopDelaySustainedMs,
    samples: contractValue.defaultDegrade.sustainedSamples,
  });
});

async function loadAgent(): Promise<void> {
  try {
    const result = await bridge.manageAgent('state');
    if (result.state) agent.value = result.state;
  } catch {
    // 读取智能体状态失败时保持当前展示。
  }
}

async function changeAgentModel(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value;
  const index = value.indexOf('::');
  if (index < 0) return;
  try {
    const result = await bridge.manageAgent('select-model', {
      providerId: value.slice(0, index),
      model: value.slice(index + 2),
    });
    if (result.state) agent.value = result.state;
  } catch {
    // 切换失败时保持原选择。
  }
}

async function changeMaxSteps(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const restore = () => { input.value = String(agent.value?.maxSteps ?? 50); };
  const value = Number(input.value);
  if (stepsBusy.value) return;
  stepsError.value = '';
  if (!Number.isInteger(value)) {
    stepsError.value = t('agent.error.invalidMaxSteps', { min: 1, max: 100 });
    restore();
    return;
  }
  stepsBusy.value = true;
  try {
    const result = await bridge.manageAgent('set-max-steps', value);
    if (result.error) {
      stepsError.value = result.error;
      restore();
      return;
    }
    if (result.state) agent.value = result.state;
  } catch {
    stepsError.value = t('common.actionFailed');
    restore();
  } finally {
    stepsBusy.value = false;
  }
}

async function changeContextWindow(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const restore = () => { input.value = agent.value?.contextWindow ? String(agent.value.contextWindow) : ''; };
  if (contextBusy.value) return;
  contextError.value = '';
  const raw = input.value.trim();
  const value = raw === '' ? 0 : Number(raw);
  if (!Number.isInteger(value) || (value !== 0 && (value < 1024 || value > 10000000))) {
    contextError.value = t('agent.error.invalidContextWindow', { min: 1024, max: 10000000 });
    restore();
    return;
  }
  contextBusy.value = true;
  try {
    const result = await bridge.manageAgent('set-context-window', value);
    if (result.error) {
      contextError.value = result.error;
      restore();
      return;
    }
    if (result.state) agent.value = result.state;
  } catch {
    contextError.value = t('common.actionFailed');
    restore();
  } finally {
    contextBusy.value = false;
  }
}

function setAgentPosition(position: 'left' | 'right'): void {
  if (agentPosition.value !== position) act('agent-position', position);
}

function applyPolicySettings(next: AgentPolicySettings, syncDrafts = false): void {
  policy.value = next;
  if (!syncDrafts) return;
  budgetMax.value = next.budgets.taskMaxInputTokens;
  budgetInput.value = String(next.budgets.taskMaxInputTokens);
  delayInput.value = String(next.degrade.eventLoopDelaySustainedMs);
  samplesInput.value = String(next.degrade.sustainedSamples);
}

async function loadPolicy(request: number): Promise<void> {
  policyError.value = '';
  try {
    const result = await bridge.manageAgent('policy-state');
    if (request !== revision) return;
    if (result.error || !result.settings || !result.contract) {
      policyError.value = result.error || t('settings.agentSecurity.loadFailed');
      return;
    }
    applyPolicySettings(result.settings, true);
    policyContract.value = result.contract;
  } catch {
    if (request === revision) policyError.value = t('settings.agentSecurity.loadFailed');
  }
}

async function changeTokenBudget(): Promise<void> {
  const bounds = tokenBounds.value;
  const max = budgetMax.value;
  const restore = () => { budgetInput.value = max === null ? '' : String(max); };
  if (!bounds || policyBusy.value) {
    restore();
    return;
  }
  budgetError.value = '';
  const raw = Number(budgetInput.value);
  if (!Number.isInteger(raw) || raw < bounds.min || raw > bounds.max) {
    restore();
    budgetError.value = t('agent.error.invalidTokenBudget', { min: bounds.min, max: bounds.max });
    return;
  }
  if (max !== null && raw === max) {
    budgetInput.value = String(raw);
    return;
  }
  policyBusy.value = 'budget';
  try {
    const result = await bridge.manageAgent('policy-set-budgets', { taskMaxInputTokens: raw });
    if (result.error) {
      restore();
      budgetError.value = result.error;
      return;
    }
    if (result.settings) {
      applyPolicySettings(result.settings, true);
    } else {
      budgetMax.value = raw;
      budgetInput.value = String(raw);
    }
  } catch {
    restore();
    budgetError.value = t('common.actionFailed');
  } finally {
    policyBusy.value = '';
  }
}

async function runPerformance(patch: Record<string, unknown>, syncDrafts = false): Promise<boolean> {
  if (!policy.value || policyBusy.value) return false;
  policyBusy.value = 'performance';
  perfStatus.value = '';
  perfStatusKind.value = '';
  try {
    const result = await bridge.manageAgent('policy-set-performance', patch);
    if (result.error) {
      perfStatus.value = result.error;
      perfStatusKind.value = 'error';
      return false;
    }
    if (result.settings) applyPolicySettings(result.settings, syncDrafts);
    perfStatus.value = t('settings.agentSecurity.saved');
    perfStatusKind.value = 'success';
    return true;
  } catch {
    perfStatus.value = t('common.actionFailed');
    perfStatusKind.value = 'error';
    return false;
  } finally {
    policyBusy.value = '';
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
  const current = policy.value;
  const contractValue = policyContract.value;
  if (!current || !contractValue || policyBusy.value) {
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
    perfStatus.value = t('agent.error.invalidDegradeThreshold', {
      minMs: delayBounds.min, maxMs: delayBounds.max, minSamples: samplesBounds.min, maxSamples: samplesBounds.max,
    });
    perfStatusKind.value = 'error';
    return;
  }
  if (delay === current.degrade.eventLoopDelaySustainedMs && samples === current.degrade.sustainedSamples) {
    syncDegradeInputs(current);
    return;
  }
  const ok = await runPerformance({ degrade: { eventLoopDelaySustainedMs: delay, sustainedSamples: samples } }, true);
  if (!ok) syncDegradeInputs(current);
}

// 设置页右上角「恢复默认」按钮触发（仅在本页签激活时响应）：
// 恢复智能体默认值（最大步数 50、上下文窗口自动、停靠右侧）以及任务 Token 预算、性能开关与降级阈值。
async function resetDefaults(): Promise<void> {
  if (stepsBusy.value || contextBusy.value || policyBusy.value) return;
  stepsError.value = '';
  contextError.value = '';
  budgetError.value = '';
  perfStatus.value = '';
  perfStatusKind.value = '';
  try {
    const steps = await bridge.manageAgent('set-max-steps', 50);
    if (steps.state) agent.value = steps.state;
  } catch {
    // 单项失败不阻塞其余默认值恢复。
  }
  try {
    const context = await bridge.manageAgent('set-context-window', 0);
    if (context.state) agent.value = context.state;
  } catch {
    // 同上。
  }
  act('agent-position', 'right');
  const contractValue = policyContract.value;
  if (contractValue) {
    try {
      const budget = await bridge.manageAgent('policy-set-budgets', {
        taskMaxInputTokens: contractValue.defaultTaskMaxInputTokens,
      });
      if (budget.settings) applyPolicySettings(budget.settings, true);
    } catch {
      // 同上。
    }
    try {
      const degrade = contractValue.defaultDegrade;
      const perf = await bridge.manageAgent('policy-set-performance', {
        performanceFirst: false,
        autoCollection: false,
        degrade: {
          eventLoopDelaySustainedMs: degrade.eventLoopDelaySustainedMs,
          sustainedSamples: degrade.sustainedSamples,
        },
      });
      if (perf.error) {
        perfStatus.value = perf.error;
        perfStatusKind.value = 'error';
        return;
      }
      if (perf.settings) applyPolicySettings(perf.settings, true);
    } catch {
      perfStatus.value = t('common.actionFailed');
      perfStatusKind.value = 'error';
      return;
    }
  }
  perfStatus.value = t('settings.resetDone');
  perfStatusKind.value = 'success';
}

watch(() => props.resetToken, () => {
  if (props.active) void resetDefaults();
});

watch(() => props.active, active => {
  const request = ++revision;
  stepsError.value = '';
  stepsBusy.value = false;
  contextError.value = '';
  contextBusy.value = false;
  policy.value = null;
  policyContract.value = null;
  policyError.value = '';
  policyBusy.value = '';
  budgetInput.value = '';
  budgetMax.value = null;
  budgetError.value = '';
  delayInput.value = '';
  samplesInput.value = '';
  perfStatus.value = '';
  perfStatusKind.value = '';
  if (!active) return;
  void loadAgent();
  void loadPolicy(request);
}, { immediate: true });

onMounted(() => {
  unsubscribeAgent = bridge.onAgentState(next => {
    agent.value = next;
  });
});

onBeforeUnmount(() => {
  unsubscribeAgent?.();
  revision += 1;
});
</script>

<template>
  <div class="ai-agent-settings">
    <div class="settings-card ai-agent">
      <div class="ai-list-heading">
        <div>
          <h2>{{ t('aiPanel.agent.title') }}</h2>
          <p>{{ t('aiPanel.agent.description') }}</p>
        </div>
      </div>
      <section class="ai-group" :aria-label="t('aiPanel.agent.group.model')">
        <h3 class="ai-subhead">{{ t('aiPanel.agent.group.model') }}</h3>
        <div class="model-select-field ai-agent-model">
          <label :for="ids.agentModel">{{ t('aiPanel.agent.model') }}</label>
          <select v-if="agentModelGroups.length" :id="ids.agentModel" :value="agentModelValue" @change="changeAgentModel">
            <optgroup v-for="group in agentModelGroups" :key="group.providerId" :label="group.providerName">
              <option v-for="model in group.models" :key="group.providerId + '::' + model" :value="group.providerId + '::' + model">{{ model }}</option>
            </optgroup>
          </select>
          <p v-else class="ai-agent-hint">{{ t('aiPanel.agent.noModel') }}</p>
        </div>
        <div class="ai-field">
          <div class="ai-field-text">
            <span :id="ids.agentPositionLabel" class="ai-field-label">{{ t('aiPanel.agent.position') }}</span>
            <p class="ai-field-hint">{{ t('aiPanel.agent.positionHint') }}</p>
          </div>
          <div class="ai-position" role="group" :aria-labelledby="ids.agentPositionLabel">
            <button
              type="button"
              class="icon"
              :class="{ 'is-active': agentPosition === 'left' }"
              :title="t('agent.positionLeft')"
              :aria-label="t('agent.positionLeft')"
              :aria-pressed="agentPosition === 'left'"
              @click="setAgentPosition('left')"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>
            </button>
            <button
              type="button"
              class="icon"
              :class="{ 'is-active': agentPosition === 'right' }"
              :title="t('agent.positionRight')"
              :aria-label="t('agent.positionRight')"
              :aria-pressed="agentPosition === 'right'"
              @click="setAgentPosition('right')"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/></svg>
            </button>
          </div>
        </div>
      </section>
      <section class="ai-group" :aria-label="t('aiPanel.agent.group.limits')">
        <h3 class="ai-subhead">{{ t('aiPanel.agent.group.limits') }}</h3>
        <div class="ai-field">
          <div class="ai-field-text">
            <label :for="ids.agentMaxSteps" class="ai-field-label">{{ t('aiPanel.agent.maxSteps') }}</label>
            <p :id="ids.agentMaxStepsHint" class="ai-field-hint">{{ t('aiPanel.agent.maxStepsHint') }}</p>
            <p v-if="stepsError" class="ai-agent-error" role="alert">{{ stepsError }}</p>
          </div>
          <input
            :id="ids.agentMaxSteps"
            class="ai-steps-input"
            type="number"
            min="1"
            max="100"
            step="1"
            inputmode="numeric"
            :value="agent?.maxSteps ?? 50"
            :disabled="stepsBusy"
            :aria-describedby="ids.agentMaxStepsHint"
            @change="changeMaxSteps"
          >
        </div>
        <div class="ai-field">
          <div class="ai-field-text">
            <label :for="ids.agentContextWindow" class="ai-field-label">{{ t('aiPanel.agent.contextWindow') }}</label>
            <p :id="ids.agentContextWindowHint" class="ai-field-hint">{{ t('aiPanel.agent.contextWindowHint') }}</p>
            <p v-if="contextError" class="ai-agent-error" role="alert">{{ contextError }}</p>
          </div>
          <input
            :id="ids.agentContextWindow"
            class="ai-steps-input"
            type="number"
            min="1024"
            max="10000000"
            step="1024"
            inputmode="numeric"
            :value="agent?.contextWindow || ''"
            :placeholder="t('aiPanel.agent.contextWindowPlaceholder')"
            :disabled="contextBusy"
            :aria-describedby="ids.agentContextWindowHint"
            @change="changeContextWindow"
          >
        </div>
      </section>
    </div>
    <div class="settings-card ai-budget">
      <div class="ai-list-heading">
        <div>
          <h2>{{ t('settings.agentSecurity.budget.section') }}</h2>
          <p>{{ t('settings.agentSecurity.budget.description') }}</p>
        </div>
      </div>
      <p v-if="policyError" class="ai-agent-error" role="alert">{{ policyError }}</p>
      <div class="ai-field">
        <div class="ai-field-text">
          <label :for="ids.agentTokenBudget" class="ai-field-label">{{ t('settings.agentSecurity.budget.taskMax') }}</label>
          <p :id="ids.agentTokenBudgetHint" class="ai-field-hint">{{ budgetHint }}</p>
          <p v-if="budgetUsage" class="ai-field-usage">{{ budgetUsage }}</p>
          <p v-if="budgetError" class="ai-agent-error" role="alert">{{ budgetError }}</p>
        </div>
        <input
          :id="ids.agentTokenBudget"
          v-model="budgetInput"
          class="ai-steps-input ai-budget-input"
          type="number"
          inputmode="numeric"
          step="1"
          :min="tokenBounds?.min"
          :max="tokenBounds?.max"
          :disabled="Boolean(policyBusy) || !tokenBounds"
          :aria-describedby="ids.agentTokenBudgetHint"
          @change="changeTokenBudget"
        >
      </div>
    </div>
    <div class="settings-card ai-performance">
      <div class="ai-list-heading">
        <div>
          <h2>{{ t('settings.agentSecurity.perf.section') }}</h2>
          <p>{{ t('settings.agentSecurity.perf.description') }}</p>
        </div>
        <button type="button" class="settings-link" @click="openSettings('performance')">{{ t('settings.agentSecurity.perf.openPerformance') }}</button>
      </div>
      <p v-if="policyError" class="ai-agent-error" role="alert">{{ policyError }}</p>
      <div class="ai-switch-list">
        <label class="settings-switch">
          <input
            type="checkbox"
            :checked="policy?.performance.performanceFirst ?? false"
            :disabled="Boolean(policyBusy) || !policy"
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
            :checked="policy?.performance.autoCollection ?? false"
            :disabled="Boolean(policyBusy) || !policy"
            @change="onPerfToggle('autoCollection', $event)"
          >
          <span class="settings-switch-text">
            <strong>{{ t('settings.agentSecurity.perf.autoCollection') }}</strong>
            <span>{{ t('settings.agentSecurity.perf.autoCollectionHint') }}</span>
          </span>
        </label>
      </div>
      <section class="ai-group" :aria-label="t('settings.agentSecurity.perf.degradeTitle')">
        <div class="ai-group-head">
          <h3 class="ai-subhead">{{ t('settings.agentSecurity.perf.degradeTitle') }}</h3>
          <p class="ai-group-desc">{{ t('settings.agentSecurity.perf.degradeDescription') }}</p>
        </div>
        <div class="ai-field">
          <div class="ai-field-text">
            <label :for="ids.agentDegradeDelay" class="ai-field-label">{{ t('settings.agentSecurity.perf.degradeDelay') }}</label>
          </div>
          <input
            :id="ids.agentDegradeDelay"
            v-model="delayInput"
            class="ai-steps-input ai-budget-input"
            type="number"
            inputmode="numeric"
            step="1"
            :min="policyContract?.degradeBounds.eventLoopDelaySustainedMs.min"
            :max="policyContract?.degradeBounds.eventLoopDelaySustainedMs.max"
            :disabled="Boolean(policyBusy) || !policyContract"
            @change="applyDegrade"
          >
        </div>
        <div class="ai-field">
          <div class="ai-field-text">
            <label :for="ids.agentDegradeSamples" class="ai-field-label">{{ t('settings.agentSecurity.perf.degradeSamples') }}</label>
          </div>
          <input
            :id="ids.agentDegradeSamples"
            v-model="samplesInput"
            class="ai-steps-input ai-budget-input"
            type="number"
            inputmode="numeric"
            step="1"
            :min="policyContract?.degradeBounds.sustainedSamples.min"
            :max="policyContract?.degradeBounds.sustainedSamples.max"
            :disabled="Boolean(policyBusy) || !policyContract"
            @change="applyDegrade"
          >
        </div>
        <p class="ai-field-hint">{{ degradeHint }}</p>
      </section>
      <p v-if="perfStatus" class="ai-status" role="status" :data-state="perfStatusKind">{{ perfStatus }}</p>
    </div>
  </div>
</template>

<style scoped>
.ai-agent-settings { display: grid; gap: 0; }
.ai-list-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.ai-list-heading h2 { margin: 0; }
.ai-list-heading p { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-list-heading > .settings-link { flex: none; }
.ai-agent, .ai-budget, .ai-performance { display: grid; gap: 12px; }
.ai-group { display: grid; gap: 12px; margin-top: 4px; padding-top: 16px; border-top: 1px solid var(--line); }
.ai-group-head { display: grid; gap: 4px; }
.ai-subhead { margin: 0; font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 600; }
.ai-group-desc { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-field { display: flex; align-items: center; justify-content: space-between; gap: 20px; }
.ai-field-text { display: grid; gap: 4px; min-width: 0; }
.ai-field-label { font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 500; }
.ai-field-hint { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-field-usage { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; font-variant-numeric: tabular-nums; }
.ai-steps-input { flex: none; width: 96px; height: 34px; padding: 0 10px; border: 1px solid var(--line); border-radius: 7px; background: var(--input); color: inherit; font: inherit; font-size: calc(13px * var(--ui-font-scale, 1)); text-align: right; font-variant-numeric: tabular-nums; }
.ai-steps-input:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.ai-steps-input:disabled { opacity: .6; }
.ai-budget-input { width: 148px; }
.ai-agent-error { margin: 0; color: var(--danger); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-agent-hint { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.ai-switch-list { display: grid; gap: 8px; }
.ai-position { display: flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); }
.icon { display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border-radius: 7px; color: var(--muted); transition: background .15s ease, color .15s ease; }
.icon .lucide-icon { width: 17px; height: 17px; stroke-width: 1.8; }
.icon:not(:disabled):hover { background: var(--hover); color: var(--text); }
.ai-position .icon { width: 28px; height: 28px; border-radius: 6px; }
.ai-position .icon.is-active { background: color-mix(in srgb, var(--green) 20%, var(--input)); color: var(--green); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--green) 55%, transparent); }
.ai-position .icon.is-active:hover { background: color-mix(in srgb, var(--green) 28%, var(--input)); color: var(--green); }
.ai-position .icon.is-active .lucide-icon { stroke-width: 2.2; }
.ai-status { margin: 0; padding: 10px 12px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.7; overflow-wrap: anywhere; }
.ai-status[data-state="success"] { color: var(--green); }
.ai-status[data-state="error"] { color: var(--danger); }
@media (max-width: 640px) {
  .ai-field { flex-direction: column; align-items: stretch; gap: 8px; }
  .ai-field > .ai-steps-input { width: 100%; }
  .ai-position { align-self: flex-start; }
}
@media (prefers-reduced-motion: reduce) { .icon { transition: none; } }
</style>
