<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { activeEngine, defaultGoogleTemplate, engineSpecOf, placeholder } from '../store/engine';
import { act, activeTab, focusAddressInput, shortcutText, state, tabUrl } from '../store/browser';
import {
  bridge,
  type AgentModelOption,
  type AgentPolicyMode,
  type AgentRuntimeMode,
  type AgentState,
  type TopSite,
} from '../api/bridge';
import { normalizeRuntimeMode } from '../agent/runtimeMode';
import AgentComposerOptions from './AgentComposerOptions.vue';
import EnginePicker from './EnginePicker.vue';
import petrelIcon from '../../../assets/branding/petrel-icon-160.png';
import { t } from '../i18n';

type HomeMode = 'search' | 'agent';

// 燕灵对话面板按需加载：停留在「搜索」或首屏简洁输入框时不加载对话逻辑与样式，保持新标签页首屏轻量。
const AgentChatPanel = defineAsyncComponent(() => import('./AgentChatPanel.vue'));
const agentPanelRef = ref<{ focus?: () => void } | null>(null);

const queryRef = ref<HTMLInputElement>();
const agentInputRef = ref<HTMLTextAreaElement>();
const AGENT_INPUT_MAX_HEIGHT = 160;
let composing = false;
let agentComposing = false;
const tab = computed(() => activeTab());
const homeHidden = computed(() => Boolean(state.panel) || Boolean(tab.value?.error) || Boolean(tab.value && !tab.value.home && (tabUrl(tab.value) || tab.value.loading)));

// 新标签页默认搜索模式；切换到「燕灵」后先显示与搜索一致的简洁输入框，开始对话后才展开完整燕灵页面。
const mode = ref<HomeMode>('search');
const agentStarted = ref(false);
const agentDraft = ref('');
const agentError = ref('');
const agentStarting = ref(false);
const agentInitialState = ref<AgentState | null>(null);
const agentConfig = reactive({
  runtimeMode: 'standard' as AgentRuntimeMode,
  policyMode: 'standard' as AgentPolicyMode,
  models: [] as AgentModelOption[],
  selection: null as { providerId: string; model: string } | null,
});
const agentFull = computed(() => mode.value === 'agent' && agentStarted.value);
let agentMetaLoaded = false;
let unsubscribeAgentState: (() => void) | undefined;

function applyAgentState(next: AgentState | null | undefined): void {
  if (!next) return;
  agentConfig.runtimeMode = normalizeRuntimeMode(next.policy?.runtimeMode);
  agentConfig.policyMode = next.policy?.mode === 'strict' ? 'strict' : 'standard';
  agentConfig.models = Array.isArray(next.models) ? next.models : [];
  agentConfig.selection = next.selection ?? null;
}

function ensureAgentMeta(): void {
  if (agentMetaLoaded) return;
  agentMetaLoaded = true;
  void bridge.manageAgent('state').then(result => {
    if (result.error) {
      agentMetaLoaded = false;
      return;
    }
    if (result.state) applyAgentState(result.state);
  }).catch(() => {
    agentMetaLoaded = false;
  });
}

function showAgentError(message: string): void {
  agentError.value = message;
}

function focusQuery(): void {
  if (!homeHidden.value && mode.value === 'search') queryRef.value?.focus();
}

function changeEngine(): void {
  void nextTick(() => queryRef.value?.focus());
}

function focusActive(): void {
  if (homeHidden.value) return;
  if (mode.value === 'agent') {
    if (agentStarted.value) agentPanelRef.value?.focus?.();
    else agentInputRef.value?.focus();
  } else {
    queryRef.value?.focus();
  }
}

function switchMode(next: HomeMode): void {
  if (mode.value === next) return;
  mode.value = next;
  if (next === 'agent') {
    ensureAgentMeta();
    void nextTick(() => {
      if (agentStarted.value) agentPanelRef.value?.focus?.();
      else {
        resizeAgentInput();
        agentInputRef.value?.focus();
      }
    });
  } else {
    void nextTick(() => queryRef.value?.focus());
  }
}

// 输入框随内容自动增高，空内容保持单行高度并由行容器垂直居中，整体默认呈现两行文字的高度。
function resizeAgentInput(): void {
  const input = agentInputRef.value;
  if (!input || input.getClientRects().length === 0) return;
  input.style.overflowY = 'hidden';
  input.style.height = 'auto';
  const content = input.scrollHeight;
  input.style.height = Math.min(content, AGENT_INPUT_MAX_HEIGHT) + 'px';
  input.style.overflowY = content > AGENT_INPUT_MAX_HEIGHT ? 'auto' : 'hidden';
}

function onAgentInput(event: Event): void {
  if (!(event as InputEvent).isComposing && agentError.value) agentError.value = '';
  resizeAgentInput();
}

function onAgentKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter') return;
  if (agentComposing || event.isComposing) {
    event.preventDefault();
    return;
  }
  if (event.shiftKey) return;
  event.preventDefault();
  void submitAgent();
}

function endAgentComposition(): void {
  agentComposing = false;
  if (agentError.value) agentError.value = '';
}

async function submitAgent(): Promise<void> {
  const raw = agentDraft.value.trim();
  if (!raw || agentStarting.value || agentComposing) return;
  agentStarting.value = true;
  agentError.value = '';
  try {
    const result = await bridge.manageAgent('send', { text: raw, newConversation: true });
    if (result.error) {
      agentError.value = result.error;
      return;
    }
    agentDraft.value = '';
    let nextState: AgentState | null = null;
    try {
      const info = await bridge.manageAgent('state');
      nextState = info.state ?? null;
      if (nextState) applyAgentState(nextState);
    } catch {
      // 状态读取失败时由对话面板挂载后自行拉取。
    }
    agentInitialState.value = nextState;
    agentStarted.value = true;
  } catch {
    agentError.value = t('agent.error.failed');
  } finally {
    agentStarting.value = false;
  }
}

// 面板内新建对话后收起完整页面，回到简洁输入框，保持与首次进入一致的起始状态。
function collapseAgent(): void {
  agentStarted.value = false;
  agentInitialState.value = null;
  agentDraft.value = '';
  agentError.value = '';
  void nextTick(() => {
    resizeAgentInput();
    agentInputRef.value?.focus();
  });
}

// 首页对话在任务运行或等待确认时离开新标签页，由面板请求打开侧栏，保证确认条与进度可见。
function openAgentSidebar(): void {
  if (state.agent?.open) return;
  act('agent-toggle', true);
}

function siteBadge(site: TopSite): string {
  try {
    return new URL(site.url).hostname.replace(/^www\./i, '').charAt(0).toUpperCase();
  } catch {
    return site.title.charAt(0).toUpperCase();
  }
}

onMounted(() => {
  focusQuery();
  resizeAgentInput();
  unsubscribeAgentState = bridge.onAgentState(applyAgentState);
});
onBeforeUnmount(() => {
  unsubscribeAgentState?.();
});
watch(() => [state.active, homeHidden.value] as const, focusActive, { flush: 'post' });
watch(agentDraft, () => { resizeAgentInput(); });

function transferInput(): void {
  const input = queryRef.value;
  if (!input?.value || composing) return;
  focusAddressInput({
    value: input.value,
    selectionStart: input.selectionStart ?? input.value.length,
    selectionEnd: input.selectionEnd ?? input.value.length,
    selectionDirection: input.selectionDirection ?? 'none',
  });
  input.value = '';
}

function onInput(event: Event): void {
  if (!(event as InputEvent).isComposing) transferInput();
}

function endComposition(): void {
  composing = false;
  transferInput();
}

function onEnter(event: KeyboardEvent): void {
  if (composing || event.isComposing) event.preventDefault();
}

function submit(): void {
  const input = queryRef.value;
  if (!input || composing || !input.value.trim()) return;
  const current = activeEngine.value;
  act('navigate', current.id === 'google' && current.template === defaultGoogleTemplate
    ? input.value : { input: input.value, engine: engineSpecOf(current) });
  input.value = '';
  input.blur();
}
</script>

<template>
  <section id="home" :hidden="homeHidden" :class="{ 'is-agent-mode': agentFull }">
    <div class="home-stage" :class="{ agent: agentFull }">
      <div class="home-hero">
        <h1><img :src="petrelIcon" width="80" height="80" alt="" draggable="false">Petrel</h1>
        <p class="home-slogan">{{ t('home.slogan') }}</p>
      </div>
      <div class="home-modes" role="tablist" :aria-label="t('home.modes.label')">
        <button
          type="button"
          role="tab"
          class="home-mode"
          :class="{ 'is-active': mode === 'search' }"
          :aria-selected="mode === 'search'"
          data-home-mode="search"
          @click="switchMode('search')"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
          <span>{{ t('home.mode.search') }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="home-mode"
          :class="{ 'is-active': mode === 'agent' }"
          :aria-selected="mode === 'agent'"
          data-home-mode="agent"
          @click="switchMode('agent')"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/></svg>
          <span>{{ t('home.mode.agent') }}</span>
        </button>
      </div>
      <div v-show="mode === 'search'" class="home-content">
        <form id="home-form" class="field home-search" @submit.prevent="submit">
          <EnginePicker id="home-engine" @change="changeEngine" />
          <input
            id="query" ref="queryRef" :aria-label="t('home.label')" :placeholder="placeholder" autocomplete="off" spellcheck="false"
            @input="onInput" @compositionstart="composing = true" @compositionend="endComposition" @keydown.enter="onEnter"
          >
          <button :aria-label="t('home.go')" :title="t('home.go')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/>
              <path d="m21.854 2.147-10.94 10.939"/>
            </svg>
          </button>
        </form>
        <div v-if="state.topSites.length" class="shortcuts">
          <button
            v-for="site in state.topSites"
            :key="site.url"
            :title="site.title + '\n' + site.url"
            @click="act('navigate', site.url)"
          >
            <img v-if="site.favicon" :src="site.favicon" width="20" height="20" alt="" draggable="false">
            <b v-else aria-hidden="true">{{ siteBadge(site) }}</b>
            <span>{{ site.title }}</span>
          </button>
        </div>
      </div>
      <div v-show="mode === 'agent' && !agentStarted" class="home-content home-agent-start">
        <form class="home-agent-launcher" :data-runtime="agentConfig.runtimeMode" @submit.prevent="submitAgent">
          <div class="home-agent-launcher-row">
            <svg class="lucide-icon home-agent-launcher-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/></svg>
            <textarea
              ref="agentInputRef" v-model="agentDraft" rows="1" :aria-label="t('home.agent.launchPlaceholder')"
              :placeholder="t('home.agent.launchPlaceholder')" autocomplete="off" spellcheck="false"
              @input="onAgentInput" @compositionstart="agentComposing = true" @compositionend="endAgentComposition" @keydown="onAgentKeydown"
            ></textarea>
            <button type="submit" class="home-agent-launcher-send" :disabled="agentStarting || !agentDraft.trim()" :aria-label="t('agent.send')" :title="t('agent.send')">
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/>
                <path d="m21.854 2.147-10.94 10.939"/>
              </svg>
            </button>
          </div>
          <AgentComposerOptions
            :runtime-mode="agentConfig.runtimeMode"
            :policy-mode="agentConfig.policyMode"
            :models="agentConfig.models"
            :selection="agentConfig.selection"
            :disabled="agentStarting"
            @state="applyAgentState"
            @error="showAgentError"
          />
        </form>
        <p v-if="agentError" class="home-agent-error" role="alert">{{ agentError }}</p>
      </div>
      <div v-if="agentStarted" v-show="mode === 'agent'" class="home-agent">
        <AgentChatPanel
          ref="agentPanelRef"
          variant="home"
          :active="!homeHidden && mode === 'agent'"
          :initial-state="agentInitialState"
          @close="switchMode('search')"
          @open-sidebar="openAgentSidebar"
          @collapse="collapseAgent"
        />
      </div>
    </div>
    <div class="home-footer"><kbd>{{ shortcutText('focus-address', 'Ctrl+L') }}</kbd> <span>{{ t('home.focusAddress') }}</span></div>
  </section>
</template>
