<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, ref, watch } from 'vue';
import { activeEngine, defaultGoogleTemplate, engineSpecOf, placeholder } from '../store/engine';
import { act, activeTab, focusAddressInput, shortcutText, state, tabUrl } from '../store/browser';
import type { TopSite } from '../api/bridge';
import petrelIcon from '../../../assets/branding/petrel-icon-160.png';
import { t } from '../i18n';

type HomeMode = 'search' | 'agent';

// 红隼对话面板按需加载：未切换到「问红隼」时不加载对话逻辑与样式，保持新标签页首屏轻量。
const AgentChatPanel = defineAsyncComponent(() => import('./AgentChatPanel.vue'));
const agentPanelRef = ref<{ focus?: () => void } | null>(null);

const queryRef = ref<HTMLInputElement>();
let composing = false;
const tab = computed(() => activeTab());
const homeHidden = computed(() => Boolean(state.panel) || Boolean(tab.value?.error) || Boolean(tab.value && !tab.value.home && (tabUrl(tab.value) || tab.value.loading)));

// 新标签页默认搜索模式；切换到「问红隼」后在同一页面内直接与 Agent 对话，不需要打开侧栏。
const mode = ref<HomeMode>('search');
const agentOpened = ref(false);

function focusQuery(): void {
  if (!homeHidden.value && mode.value === 'search') queryRef.value?.focus();
}

function focusActive(): void {
  if (homeHidden.value) return;
  if (mode.value === 'agent') agentPanelRef.value?.focus?.();
  else queryRef.value?.focus();
}

function switchMode(next: HomeMode): void {
  if (mode.value === next) return;
  mode.value = next;
  if (next === 'agent') {
    agentOpened.value = true;
    void nextTick(() => agentPanelRef.value?.focus?.());
  } else {
    void nextTick(() => queryRef.value?.focus());
  }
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

onMounted(focusQuery);
watch(() => [state.active, homeHidden.value] as const, focusActive, { flush: 'post' });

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
  <section id="home" :hidden="homeHidden" :class="{ 'is-agent-mode': mode === 'agent' }">
    <div class="home-stage" :class="mode">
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
          <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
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
      <div v-if="agentOpened" v-show="mode === 'agent'" class="home-agent">
        <AgentChatPanel
          ref="agentPanelRef"
          variant="home"
          :active="!homeHidden && mode === 'agent'"
          @close="switchMode('search')"
          @open-sidebar="openAgentSidebar"
        />
      </div>
    </div>
    <div class="home-footer"><kbd>{{ shortcutText('focus-address', 'Ctrl+L') }}</kbd> <span>{{ t('home.focusAddress') }}</span></div>
  </section>
</template>
