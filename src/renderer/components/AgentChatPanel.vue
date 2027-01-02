<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { shortcutText, state } from '../store/browser';
import {
  bridge,
  onAgentEntry,
  type AgentEntryPayload,
  type AgentRuntimeMode,
  type AgentState,
  type AgentToolCall,
  type AgentConversation,
  type AgentSkill,
  type AgentUsage,
  type AgentMessage,
} from '../api/bridge';
import { renderMarkdown } from '../utils/markdown';
import {
  composeEntryPrompt,
  composeOutgoingText,
  isEntryAction,
  normalizeSelection,
  selectionPreview,
} from '../agent/agentEntry';
import { RUNTIME_MODES, degradeReasonList, isDegradeActive, normalizeRuntimeMode } from '../agent/runtimeMode';
import ConfirmDialog from './ConfirmDialog.vue';
import { language, t } from '../i18n';

const props = withDefaults(defineProps<{
  // sidebar：燕灵侧栏（宽度由外层控制）；home：新标签页内嵌对话卡片。
  variant?: 'sidebar' | 'home';
  // home 变体下是否处于可见状态：任务运行或等待确认时离开新标签页，会请求打开侧栏以保持确认条可见。
  active?: boolean;
  // 是否订阅 A7 划词/右键入口事件（仅侧栏处理，避免与首页同时挂载时重复发送）。
  entries?: boolean;
}>(), { variant: 'sidebar', active: true, entries: false });
const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'open-sidebar'): void;
}>();

const emptyState = (): AgentState => ({
  running: false,
  streaming: false,
  error: '',
  storageWarning: '',
  policyWarning: '',
  policy: { mode: 'strict', runtimeMode: 'standard' },
  confirm: null,
  selection: null,
  models: [],
  maxSteps: 50,
  contextWindow: 0,
  page: null,
  conversations: [],
  currentId: null,
  skills: [],
  messages: [],
  usage: { inputTokens: 0, outputTokens: 0, calls: 0 },
  context: { tokens: 0, window: 128000, rate: 0, model: '' },
});

const session = ref<AgentState>(emptyState());
const draft = ref('');
const localError = ref('');
const listRef = ref<HTMLDivElement>();
const inputRef = ref<HTMLTextAreaElement>();
const expanded = ref<Record<string, boolean>>({});
const autoScroll = ref(true);
const drawer = ref<'' | 'history' | 'skills'>('');
const renamingId = ref('');
const renameDraft = ref('');
const skillForm = ref<{ id: string; name: string; description: string; sites: string; instructions: string; enabled: boolean } | null>(null);
const skillError = ref('');
type PendingDelete = { kind: 'chat'; conv: AgentConversation } | { kind: 'skill'; skill: AgentSkill };
const pendingDelete = ref<PendingDelete | null>(null);
const deleting = ref(false);
// A8 运行模式切换状态（失败沿用 localError 展示）。
const runtimeModes = RUNTIME_MODES;
const modeBusy = ref(false);
// 上下文 chips：当前页与选区默认固定；未固定时不随消息发送。
const pagePinned = ref(true);
const selectionPinned = ref(true);
const selectionChip = ref<{ text: string; preview: string } | null>(null);
// C4 预算超限横幅：continue 成功后收起；stop 仅本地收起（按当时的 used 标记），不回传主进程。
const budgetBusy = ref(false);
const budgetDismissedFor = ref<number | null>(null);
let unsubscribe: (() => void) | undefined;
let unsubscribeDelta: (() => void) | undefined;
let unsubscribeEntry: (() => void) | undefined;

const errorText = computed(() => localError.value || session.value.error || session.value.storageWarning);

const runtimeMode = computed<AgentRuntimeMode>(() => normalizeRuntimeMode(session.value.policy?.runtimeMode));

const degradeActive = computed(() => isDegradeActive(session.value.degrade));
const degradeTip = computed(() => {
  const badge = t('agent.degrade.badge');
  const reasons = degradeReasonList(session.value.degrade).map(reason => {
    const key = 'agent.degrade.reason.' + reason;
    const text = t(key);
    return text === key ? t('agent.degrade.reason.unknown') : text;
  });
  return reasons.length ? badge + ': ' + reasons.join(t('common.listSeparator')) : badge;
});

const deleteDialog = computed(() => {
  const pending = pendingDelete.value;
  if (!pending) return null;
  if (pending.kind === 'chat') {
    const conv = pending.conv;
    return {
      title: t('agent.deleteTitle'),
      message: t('agent.deleteConfirm'),
      subject: conv.title || t('agent.untitled'),
      meta: t('agent.deleteMeta', { count: conv.count, time: formatTime(conv.updatedAt) }),
      confirmLabel: t('common.confirmDelete'),
      cancelLabel: t('common.cancelDelete'),
    };
  }
  const skill = pending.skill;
  return {
    title: t('agent.skillDeleteTitle'),
    message: t('agent.skillDeleteConfirm'),
    subject: skill.name,
    meta: skill.sites.length ? skill.sites.join(' · ') : t('agent.skillNoSites'),
    confirmLabel: t('common.confirmDelete'),
    cancelLabel: t('common.cancelDelete'),
  };
});

const inputStyle = computed(() => {
  const standard = state.font.standard.replace(/["\\\r\n]/g, '').trim();
  return { fontFamily: standard ? `"${standard}", "Times New Roman", serif` : '"Times New Roman", serif' };
});

const lastAssistantId = computed(() => {
  const list = session.value.messages;
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index].role === 'assistant') return list[index].id;
  }
  return '';
});

const pageHost = computed(() => {
  const page = session.value.page;
  if (!page) return '';
  try {
    return new URL(page.url).host;
  } catch {
    return '';
  }
});

const pageChipLabel = computed(() => {
  const page = session.value.page;
  if (!page) return '';
  const title = (page.title || '').trim();
  return selectionPreview(title || pageHost.value || page.url || '', 40);
});

function formatNumber(value: number): string {
  const count = Math.max(0, Math.round(Number(value) || 0));
  try {
    return new Intl.NumberFormat(language.value === 'en-US' ? 'en-US' : 'zh-CN').format(count);
  } catch {
    return String(count);
  }
}

// C4 成本与预算展示：缺失字段不显示对应项；未产生任何用量时整条信息栏隐藏。
const inputTokens = computed(() => Math.max(0, Number(session.value.usage?.inputTokens) || 0));
const cachedTokensValue = computed<number | null>(() => {
  const usage = session.value.usage;
  if (!usage) return null;
  if (typeof usage.cachedInputTokens === 'number' && Number.isFinite(usage.cachedInputTokens)) {
    return Math.max(0, usage.cachedInputTokens);
  }
  if (typeof usage.cachedTokens === 'number' && Number.isFinite(usage.cachedTokens)) {
    return Math.max(0, usage.cachedTokens);
  }
  return null;
});
const cacheHitText = computed(() => {
  const rate = session.value.usage?.cacheHitRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '';
  return (Math.max(0, Math.min(1, rate)) * 100).toFixed(1) + '%';
});
const showCached = computed(() => inputTokens.value > 0 && cachedTokensValue.value !== null);
const showCacheHit = computed(() => inputTokens.value > 0 && cacheHitText.value !== '');

const taskBudget = computed(() => {
  const task = session.value.budget?.task;
  return task && typeof task === 'object' ? task : null;
});
const budgetRatio = computed(() => {
  const task = taskBudget.value;
  if (!task) return 0;
  const max = Number(task.maxInputTokens) || 0;
  const used = Number(task.used) || 0;
  const ratio = typeof task.ratio === 'number' && Number.isFinite(task.ratio) ? task.ratio : max > 0 ? used / max : 0;
  return Math.max(0, Math.min(1, ratio));
});
const budgetWidth = computed(() => (budgetRatio.value * 100).toFixed(1) + '%');
const budgetAriaNow = computed(() => Math.round(budgetRatio.value * 100));
const budgetProgressText = computed(() => {
  const task = taskBudget.value;
  if (!task) return '';
  return t('agent.budget.progress', { used: formatNumber(task.used), max: formatNumber(task.maxInputTokens) });
});
const showMetrics = computed(() => {
  if (inputTokens.value > 0 || (cachedTokensValue.value ?? 0) > 0) return true;
  const task = taskBudget.value;
  if (!task) return false;
  const used = Number(task.used) || 0;
  return used > 0 || task.status === 'warn' || task.status === 'exceeded';
});
const budgetBannerVisible = computed(() => {
  const task = taskBudget.value;
  if (!task || task.status !== 'exceeded') return false;
  return budgetDismissedFor.value !== (Number(task.used) || 0);
});

watch(() => taskBudget.value?.status, status => {
  if (status !== 'exceeded') budgetDismissedFor.value = null;
});

const suggestions = computed(() => (
  props.variant === 'home'
    ? [
        t('agent.suggestion.theme'),
        t('agent.suggestion.history'),
        t('home.agent.suggestion.bookmarks'),
      ]
    : [
        t('agent.suggestion.summarize'),
        t('agent.suggestion.theme'),
        t('agent.suggestion.history'),
      ]
));
const closeTitle = computed(() => (
  props.variant === 'home'
    ? t('home.agent.close')
    : t('agent.closeTitle', { shortcut: shortcutText('agent', 'F8') })
));

// 按消息 id 缓存 Markdown 渲染结果，流式输出时只重新渲染变化的那条消息。
const mdCache = new Map<string, { content: string; html: string }>();
// P3 / PF6：流式增量按 id 直接定位当前消息节点（O(1)），不再对整份消息列表做 O(n) find；
// 收到整份新状态（session.value 被替换）时按需重建索引，保持索引与列表一致。
let messageIndex = new Map<string, AgentMessage>();
let indexedSession: AgentState | null = null;
function ensureMessageIndex(): Map<string, AgentMessage> {
  const current = session.value;
  if (indexedSession !== current) {
    indexedSession = current;
    messageIndex = new Map(current.messages.map(item => [item.id, item]));
  }
  return messageIndex;
}
function renderMessage(message: AgentMessage): string {
  const cached = mdCache.get(message.id);
  if (cached && cached.content === message.content) return cached.html;
  const html = renderMarkdown(message.content);
  mdCache.set(message.id, { content: message.content, html });
  if (mdCache.size > 400) {
    const active = new Set(session.value.messages.map(item => item.id));
    for (const key of mdCache.keys()) {
      if (!active.has(key)) mdCache.delete(key);
    }
  }
  return html;
}

// 只观察最后一条消息的内容、工具结果和运行状态，避免深度遍历整份会话。
const scrollSignal = computed(() => {
  const list = session.value.messages;
  const last = list[list.length - 1];
  let callResultLength = 0;
  for (const call of last?.toolCalls ?? []) callResultLength += (call.result?.length ?? 0);
  return [
    session.value.currentId ?? '',
    list.length,
    last?.content.length ?? 0,
    callResultLength,
    session.value.running ? 1 : 0,
    session.value.streaming ? 1 : 0,
    session.value.confirm ? session.value.confirm.id : '',
  ].join(':');
});

watch(scrollSignal, () => {
  if (!autoScroll.value) return;
  void nextTick(() => {
    const list = listRef.value;
    if (list) list.scrollTop = list.scrollHeight;
  });
});

function onScroll(): void {
  const list = listRef.value;
  if (!list) return;
  autoScroll.value = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
}

function scrollToBottom(): void {
  autoScroll.value = true;
  void nextTick(() => {
    const list = listRef.value;
    if (list) list.scrollTop = list.scrollHeight;
  });
}

const MAX_INPUT_HEIGHT = 140;

function resizeInput(): void {
  const input = inputRef.value;
  if (!input) return;
  // 先隐藏滚动条再测量，避免滚动条占宽导致换行变化；只有达到最大高度后才允许滚动
  input.style.overflowY = 'hidden';
  input.style.height = 'auto';
  const content = input.scrollHeight;
  input.style.height = Math.min(content, MAX_INPUT_HEIGHT) + 'px';
  input.style.overflowY = content > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
}

function useSuggestion(text: string): void {
  draft.value = text;
  void submit();
}

async function call(action: string, value?: unknown): Promise<boolean> {
  localError.value = '';
  const result = await bridge.manageAgent(action, value);
  if (result.state) session.value = result.state;
  if (result.error) {
    localError.value = result.error;
    return false;
  }
  return true;
}

async function setRuntimeMode(mode: AgentRuntimeMode): Promise<void> {
  if (modeBusy.value || runtimeMode.value === mode) return;
  modeBusy.value = true;
  localError.value = '';
  try {
    const result = await bridge.manageAgent('set-runtime-mode', mode);
    if (result.error) {
      localError.value = result.error;
      return;
    }
    if (result.state) session.value = result.state;
    const next = normalizeRuntimeMode(result.runtimeMode ?? session.value.policy?.runtimeMode ?? mode);
    // 以主进程返回的运行模式为准同步本地状态；不清空会话、不影响确认条。
    if (session.value.policy?.runtimeMode !== next) {
      session.value.policy = {
        ...(session.value.policy ?? { mode: 'strict' as const }),
        runtimeMode: next,
      };
    }
  } catch {
    localError.value = t('agent.error.failed');
  } finally {
    modeBusy.value = false;
  }
}

async function continueTask(): Promise<void> {
  const task = taskBudget.value;
  if (!task || budgetBusy.value) return;
  budgetBusy.value = true;
  localError.value = '';
  try {
    const result = await bridge.manageAgent('task-continue', { extraTokens: Math.max(0, Number(task.maxInputTokens) || 0) });
    if (result.error) {
      localError.value = result.error;
      return;
    }
    if (result.state) session.value = result.state;
    budgetDismissedFor.value = Number(task.used) || 0;
  } catch {
    localError.value = t('agent.error.failed');
  } finally {
    budgetBusy.value = false;
  }
}

function stopTask(): void {
  const task = taskBudget.value;
  // 仅本地收起横幅并标记已停止（按当前 used 记录），不回传主进程。
  budgetDismissedFor.value = task ? Number(task.used) || 0 : 0;
}

function clearSelection(): void {
  selectionChip.value = null;
  selectionPinned.value = true;
}

async function handleEntry(payload: AgentEntryPayload): Promise<void> {
  if (!payload || typeof payload !== 'object') return;
  const action = isEntryAction(payload.action) ? payload.action : 'ask';
  const text = normalizeSelection(payload.text);
  if (!text) return;
  // 新选区替换旧 chip 并恢复默认固定。
  selectionChip.value = { text, preview: selectionPreview(text) };
  selectionPinned.value = true;
  if (action === 'ask') {
    // 问燕灵：保留 chip、聚焦输入框，不自动发送。
    void nextTick(() => {
      resizeInput();
      inputRef.value?.focus();
    });
    return;
  }
  const prompt = composeEntryPrompt(action, text, t);
  if (!prompt) return;
  if (session.value.running) {
    // 运行中无法自动发送：退化为草稿并清空选区 chip，避免下次发送重复附加。
    if (!draft.value.trim()) draft.value = prompt;
    clearSelection();
    void nextTick(() => {
      resizeInput();
      inputRef.value?.focus();
    });
    return;
  }
  localError.value = '';
  const result = await bridge.manageAgent('send', prompt);
  clearSelection();
  if (result.error) {
    localError.value = result.error;
    if (!draft.value.trim()) draft.value = prompt;
    void nextTick(resizeInput);
    return;
  }
  if (result.state) session.value = result.state;
  scrollToBottom();
}

async function submit(): Promise<void> {
  const raw = draft.value.trim();
  if (!raw || session.value.running) return;
  const text = composeOutgoingText({
    text: raw,
    selection: selectionChip.value?.text ?? '',
    selectionPinned: selectionPinned.value,
    page: session.value.page,
    pagePinned: pagePinned.value,
  }, t);
  if (!text) return;
  localError.value = '';
  draft.value = '';
  void nextTick(resizeInput);
  const result = await bridge.manageAgent('send', text);
  if (result.error) {
    localError.value = result.error;
    if (!draft.value) draft.value = raw;
    return;
  }
  if (result.state) session.value = result.state;
  scrollToBottom();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submit();
  }
}

async function stop(): Promise<void> {
  await bridge.manageAgent('cancel');
}

// 确认条回答：统一发送 decision（action: allow/allow-session/allow-site/deny；
// egress: allow-redacted/allow-raw/allow-session/allow-site/deny）。
async function answerConfirm(decision: string): Promise<void> {
  const confirm = session.value.confirm;
  if (!confirm) return;
  localError.value = '';
  const result = await bridge.manageAgent('confirm-tool', { id: confirm.id, decision });
  if (result.state) session.value = result.state;
  if (result.error) localError.value = result.error;
}

async function newChat(): Promise<void> {
  if (session.value.running) return;
  localError.value = '';
  expanded.value = {};
  draft.value = '';
  drawer.value = '';
  renamingId.value = '';
  pendingDelete.value = null;
  skillForm.value = null;
  clearSelection();
  await call('reset');
  void nextTick(() => {
    resizeInput();
    inputRef.value?.focus();
  });
}

function closePanel(): void {
  emit('close');
}

function openSidebar(): void {
  emit('open-sidebar');
}

function toggleCall(id: string): void {
  expanded.value[id] = !expanded.value[id];
}

function toolLabel(name: string): string {
  const key = 'agent.tool.' + name;
  const label = t(key);
  return label === key ? name : label;
}

const confirmIsEgress = computed(() => session.value.confirm?.kind === 'egress');
const confirmHeading = computed(() => {
  const confirm = session.value.confirm;
  if (!confirm) return '';
  if (confirm.kind === 'egress') return t('agent.confirm.egressTitle');
  const name = confirm.tool || confirm.name;
  return name ? toolLabel(name) : confirm.title;
});
const confirmBadgeLevel = computed(() => {
  const confirm = session.value.confirm;
  if (!confirm) return '';
  return (confirm.kind === 'egress' ? confirm.egressLevel : confirm.risk) ?? '';
});
const confirmBadge = computed(() => {
  const level = confirmBadgeLevel.value;
  if (!level) return '';
  return confirmIsEgress.value ? t('agent.policy.egress.' + level) : t('agent.policy.risk.' + level);
});
const confirmOriginHost = computed(() => {
  const origin = session.value.confirm?.origin ?? '';
  if (!origin) return '';
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
});
const confirmMore = computed(() => {
  const count = (session.value.confirm?.queueLength ?? 1) - 1;
  return count > 0 ? t('agent.confirm.queueMore', { count }) : '';
});
const confirmMessageText = computed(() => {
  const confirm = session.value.confirm;
  if (!confirm) return '';
  if (confirm.kind === 'egress') return confirm.message || t('agent.confirm.egressMessage');
  return confirm.message;
});
const confirmCategories = computed(() => {
  const confirm = session.value.confirm;
  if (!confirm || !Array.isArray(confirm.categories)) return [];
  return confirm.categories.map(item => ({
    id: item.id,
    label: item.labelKey ? t(item.labelKey) : t('agent.confirm.category.' + item.id),
    count: Math.max(0, Number(item.count) || 0),
  }));
});
const confirmArgsSummary = computed(() => {
  const confirm = session.value.confirm;
  if (!confirm || confirm.kind === 'egress') return '';
  return confirm.argsSummary ?? '';
});
// 授权按钮只在可持久/可会话授权时显示：alwaysConfirm（R3、fill_saved_login）与无痕均不显示。
const confirmCanSession = computed(() => {
  const confirm = session.value.confirm;
  if (!confirm || confirm.persistable !== true || confirm.alwaysConfirm === true) return false;
  return Array.isArray(confirm.scopes) && confirm.scopes.includes('session-site');
});
const confirmCanSite = computed(() => {
  const confirm = session.value.confirm;
  if (!confirm || confirm.persistable !== true || confirm.alwaysConfirm === true) return false;
  return Array.isArray(confirm.scopes) && confirm.scopes.includes('site-rule');
});

function argsSummary(call: AgentToolCall): string {
  const entries = Object.entries(call.arguments ?? {});
  if (!entries.length) return '';
  const text = entries
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ')
    .replace(/\s+/g, ' ');
  return text.length > 48 ? text.slice(0, 48) + '…' : text;
}

function toggleDrawer(name: 'history' | 'skills'): void {
  drawer.value = drawer.value === name ? '' : name;
  renamingId.value = '';
  pendingDelete.value = null;
  skillForm.value = null;
  skillError.value = '';
}

function formatTime(value: number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function formatTokens(value: number): string {
  const count = Math.max(0, Number(value) || 0);
  if (count < 1000) return String(Math.round(count));
  if (count < 1000000) {
    return (count / 1000).toFixed(count < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k';
  }
  return (count / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
}

function percentText(rate: number): string {
  const pct = Math.max(0, Math.min(1, Number(rate) || 0)) * 100;
  if (pct > 0 && pct < 0.1) return '<0.1%';
  return (pct < 10 ? pct.toFixed(1) : pct.toFixed(0)).replace(/\.0$/, '') + '%';
}

function usageTip(usage: AgentUsage): string {
  const tip = t('agent.usage.tip', { input: usage.inputTokens.toLocaleString(), output: usage.outputTokens.toLocaleString() });
  return usage.estimated ? tip + ' ' + t('agent.usage.estimated') : tip;
}

const contextPercent = computed(() => percentText(session.value.context?.rate ?? 0));
const contextLevel = computed(() => {
  const rate = session.value.context?.rate ?? 0;
  if (rate >= 0.9) return 'high';
  if (rate >= 0.7) return 'warn';
  return 'normal';
});
const RING_RADIUS = 7.5;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
const contextRingOffset = computed(() => {
  const rate = Math.max(0, Math.min(1, session.value.context?.rate ?? 0));
  return RING_LENGTH * (1 - rate);
});
const contextTitle = computed(() => t('agent.context.tip', {
  used: formatTokens(session.value.context.tokens),
  window: formatTokens(session.value.context.window),
  percent: contextPercent.value,
  input: formatTokens(session.value.usage.inputTokens),
  output: formatTokens(session.value.usage.outputTokens),
  calls: session.value.usage.calls,
}));

async function openChat(conv: AgentConversation): Promise<void> {
  if (session.value.running) return;
  if (conv.id === session.value.currentId) {
    drawer.value = '';
    return;
  }
  expanded.value = {};
  if (await call('open-chat', conv.id)) {
    drawer.value = '';
    scrollToBottom();
  }
}

function startRename(conv: AgentConversation): void {
  renamingId.value = conv.id;
  renameDraft.value = conv.title || '';
  void nextTick(() => {
    const input = document.querySelector<HTMLInputElement>('.agent-conv-rename');
    input?.focus();
    input?.select();
  });
}

async function commitRename(conv: AgentConversation): Promise<void> {
  if (renamingId.value !== conv.id) return;
  const title = renameDraft.value.trim();
  renamingId.value = '';
  if (!title || title === conv.title) return;
  await call('rename-chat', { id: conv.id, title });
}

function removeChat(conv: AgentConversation): void {
  if (session.value.running && conv.id === session.value.currentId) return;
  pendingDelete.value = { kind: 'chat', conv };
}

function cancelDelete(): void {
  if (deleting.value) return;
  pendingDelete.value = null;
}

async function confirmDelete(): Promise<void> {
  const pending = pendingDelete.value;
  if (!pending || deleting.value) return;
  deleting.value = true;
  try {
    if (pending.kind === 'chat') {
      if (session.value.running && pending.conv.id === session.value.currentId) return;
      await call('delete-chat', pending.conv.id);
    } else {
      await call('delete-skill', pending.skill.id);
    }
  } finally {
    deleting.value = false;
    pendingDelete.value = null;
  }
}

function editSkill(skill?: AgentSkill): void {
  skillError.value = '';
  skillForm.value = skill
    ? {
        id: skill.id,
        name: skill.name,
        description: skill.description,
        sites: skill.sites.join('\n'),
        instructions: skill.instructions,
        enabled: skill.enabled,
      }
    : { id: '', name: '', description: '', sites: '', instructions: '', enabled: true };
}

async function saveSkillForm(): Promise<void> {
  const form = skillForm.value;
  if (!form) return;
  if (!form.name.trim() || !form.instructions.trim()) {
    skillError.value = t('agent.skillRequired');
    return;
  }
  skillError.value = '';
  const ok = await call('save-skill', {
    ...(form.id ? { id: form.id } : {}),
    name: form.name.trim(),
    description: form.description.trim(),
    sites: form.sites.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean),
    instructions: form.instructions.trim(),
    enabled: form.enabled,
  });
  if (ok) skillForm.value = null;
  else skillError.value = localError.value;
}

async function toggleSkill(skill: AgentSkill): Promise<void> {
  await call('save-skill', { id: skill.id, enabled: !skill.enabled });
}

function removeSkill(skill: AgentSkill): void {
  pendingDelete.value = { kind: 'skill', skill };
}

function closeSkillStep(): void {
  if (skillForm.value) skillForm.value = null;
  else drawer.value = '';
}

// 首页内嵌对话在离开新标签页（任务运行或等待确认）时请求打开侧栏：
// 避免 Agent 导航当前标签页或切换标签后确认条/运行状态不可见。侧栏打开由外层去重。
watch(
  () => [props.variant, props.active, session.value.running, session.value.confirm?.id ?? ''] as const,
  ([variant, active, running, confirmId]) => {
    if (variant !== 'home' || active) return;
    if (running || confirmId) emit('open-sidebar');
  },
  { flush: 'post' },
);

function focusInput(): void {
  void nextTick(() => {
    resizeInput();
    inputRef.value?.focus();
  });
}

defineExpose({ focus: focusInput });

onMounted(() => {
  unsubscribe = bridge.onAgentState(state => {
    session.value = state;
  });
  unsubscribeDelta = bridge.onAgentDelta(({ messageId, delta }) => {
    if (!delta) return;
    // P3 / PF6：80ms 合批的流式增量只更新目标消息节点（O(1) 定位），不触发整列表查找/整页重建。
    const index = ensureMessageIndex();
    let target = index.get(messageId);
    if (!target) {
      target = { id: messageId, role: 'assistant', content: '', createdAt: Date.now(), toolCalls: [] };
      session.value.messages.push(target);
      index.set(messageId, target);
    }
    target.content += delta;
    if (!session.value.streaming) session.value.streaming = true;
  });
  if (props.entries) {
    unsubscribeEntry = onAgentEntry(payload => {
      void handleEntry(payload);
    });
  }
  void bridge.manageAgent('state').then(result => {
    if (result.state) session.value = result.state;
  });
  // 初始化降级状态（state 推送已包含 degrade，这里兜底拉取一次；动作不存在时静默忽略）。
  void bridge.manageAgent('degrade-state').then(result => {
    if (result.degrade) session.value.degrade = result.degrade;
  }).catch(() => {
    // 降级状态读取失败不影响侧栏其它功能。
  });
  focusInput();
});

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribeDelta?.();
  unsubscribeEntry?.();
});
</script>

<template>
  <div class="agent-panel" :class="['is-' + props.variant, { 'is-empty': !session.messages.length }]" :aria-label="t('agent.title')">
    <header class="agent-head">
      <div class="agent-head-main">
        <div class="agent-heading">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>
          </svg>
          <span>{{ t('agent.title') }}</span>
        </div>
        <div class="agent-mode-switch" role="group" :aria-label="t('agent.mode.switch')">
          <button
            v-for="mode in runtimeModes"
            :key="mode"
            type="button"
            class="agent-mode-btn"
            :class="{ 'is-active': runtimeMode === mode }"
            :data-mode="mode"
            :title="t('agent.policy.mode.' + mode)"
            :aria-label="t('agent.policy.mode.' + mode)"
            :aria-pressed="runtimeMode === mode"
            :disabled="modeBusy"
            @click="setRuntimeMode(mode)"
          >
            <svg v-if="mode === 'readonly'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>
            <svg v-else-if="mode === 'standard'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>
            <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/></svg>
          </button>
        </div>
      </div>
      <div class="agent-head-actions">
        <span
          v-if="session.context.tokens > 0"
          class="agent-ring"
          :data-level="contextLevel"
          :title="contextTitle"
          role="img"
          :aria-label="contextTitle"
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <circle class="agent-ring-track" cx="10" cy="10" :r="RING_RADIUS" />
            <circle
              class="agent-ring-value"
              cx="10"
              cy="10"
              :r="RING_RADIUS"
              :stroke-dasharray="RING_LENGTH"
              :stroke-dashoffset="contextRingOffset"
            />
          </svg>
          <span class="agent-ring-text">{{ contextPercent }}</span>
        </span>
        <button type="button" class="icon" :title="t('agent.history')" :aria-label="t('agent.history')" :aria-expanded="drawer === 'history'" @click="toggleDrawer('history')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>
        </button>
        <button type="button" class="icon" :title="t('agent.skills')" :aria-label="t('agent.skills')" :aria-expanded="drawer === 'skills'" @click="toggleDrawer('skills')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/></svg>
        </button>
        <button type="button" class="icon" :disabled="session.running" :title="t('agent.newChat')" :aria-label="t('agent.newChat')" @click="newChat">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        </button>
        <button v-if="props.variant === 'home'" type="button" class="icon" :title="t('home.agent.openSidebar')" :aria-label="t('home.agent.openSidebar')" @click="openSidebar">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/></svg>
        </button>
        <button type="button" class="icon" :title="closeTitle" :aria-label="t('agent.close')" @click="closePanel">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </header>
    <div v-if="degradeActive" class="agent-degradebar">
      <span class="agent-degrade" role="status" :title="degradeTip" :aria-label="degradeTip">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>
        <span class="agent-degrade-text">{{ t('agent.degrade.badge') }}</span>
      </span>
    </div>
    <div v-if="session.page" class="agent-context" :title="session.page.url">
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
      <span class="agent-context-title">{{ session.page.title || session.page.url }}</span>
      <span v-if="pageHost" class="agent-context-host">{{ pageHost }}</span>
    </div>
    <div v-else class="agent-context agent-context-empty">
      <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
      <span>{{ t('agent.contextNone') }}</span>
    </div>
    <div v-if="showMetrics" class="agent-metrics">
      <div class="agent-metrics-row">
        <span class="agent-metric" :title="t('agent.cost.input')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg>
          <span class="agent-metric-label">{{ t('agent.cost.input') }}</span>
          <span class="agent-metric-value">{{ formatNumber(inputTokens) }}</span>
        </span>
        <span v-if="showCached" class="agent-metric" :title="t('agent.cost.cached')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>
          <span class="agent-metric-label">{{ t('agent.cost.cached') }}</span>
          <span class="agent-metric-value">{{ formatNumber(cachedTokensValue ?? 0) }}</span>
        </span>
        <span v-if="showCacheHit" class="agent-metric" :title="t('agent.cost.cacheHit')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><line x1="19" x2="5" y1="5" y2="19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/></svg>
          <span class="agent-metric-label">{{ t('agent.cost.cacheHit') }}</span>
          <span class="agent-metric-value">{{ cacheHitText }}</span>
        </span>
      </div>
      <div v-if="taskBudget" class="agent-budget" :data-status="taskBudget.status">
        <div class="agent-budget-head">
          <span class="agent-budget-title">{{ t('agent.budget.title') }}</span>
          <span class="agent-budget-count">{{ budgetProgressText }}</span>
        </div>
        <div
          class="agent-budget-bar"
          role="progressbar"
          :aria-label="t('agent.budget.title')"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="budgetAriaNow"
          :title="budgetProgressText"
        >
          <span class="agent-budget-fill" :style="{ width: budgetWidth }"></span>
        </div>
      </div>
      <div v-if="budgetBannerVisible" class="agent-budget-banner" role="alert">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/></svg>
        <span class="agent-budget-banner-text">{{ t('agent.budget.exceeded') }}</span>
        <div class="agent-budget-banner-actions">
          <button
            type="button"
            class="agent-budget-btn is-continue"
            :disabled="budgetBusy"
            :title="t('agent.budget.continue')"
            :aria-label="t('agent.budget.continue')"
            @click="continueTask"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>
          </button>
          <button
            type="button"
            class="agent-budget-btn is-stop"
            :disabled="budgetBusy"
            :title="t('agent.budget.stop')"
            :aria-label="t('agent.budget.stop')"
            @click="stopTask"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="14" height="14" x="5" y="5" rx="2"/></svg>
          </button>
        </div>
      </div>
    </div>
    <div ref="listRef" class="agent-messages" @scroll="onScroll">
      <div v-if="!session.messages.length" class="agent-empty">
        <div v-if="props.variant !== 'home'" class="agent-empty-icon">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>
        </div>
        <h2>{{ t('agent.emptyTitle') }}</h2>
        <p>{{ t('agent.emptyHint') }}</p>
        <div v-if="props.variant !== 'home'" class="agent-suggestions">
          <button v-for="item in suggestions" :key="item" type="button" class="agent-suggestion" @click="useSuggestion(item)">{{ item }}</button>
        </div>
      </div>
      <template v-for="message in session.messages" :key="message.id">
        <div v-if="message.role === 'user'" class="agent-message is-user">
          <div class="agent-bubble agent-md" v-html="renderMessage(message)"></div>
        </div>
        <div v-else class="agent-message is-assistant">
          <div
            v-if="message.content"
            class="agent-text agent-md"
            :class="{ 'is-streaming': session.streaming && message.id === lastAssistantId }"
            v-html="renderMessage(message)"
          ></div>
          <div
            v-for="call in message.toolCalls ?? []"
            :key="call.id"
            class="agent-tool"
            :data-status="call.status"
            :data-error="call.isError"
          >
            <button type="button" class="agent-tool-head" :aria-expanded="Boolean(expanded[call.id])" @click="toggleCall(call.id)">
              <span class="agent-tool-state">
                <svg v-if="call.status === 'running'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
                <svg v-else-if="call.status === 'cancelled'" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>
                <svg v-else-if="call.isError" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
                <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
              </span>
              <span class="agent-tool-name">{{ toolLabel(call.name) }}</span>
              <span class="agent-tool-args">{{ argsSummary(call) }}</span>
              <svg class="lucide-icon agent-tool-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <pre v-if="expanded[call.id]" class="agent-tool-result">{{ call.result || '…' }}</pre>
          </div>
          <div v-if="message.usage" class="agent-usage" :title="usageTip(message.usage)">
            <span class="agent-usage-in">{{ t('agent.usage.input') }} {{ formatTokens(message.usage.inputTokens) }}</span>
            <span class="agent-usage-out">{{ t('agent.usage.output') }} {{ formatTokens(message.usage.outputTokens) }}</span>
            <span v-if="message.usage.estimated" class="agent-usage-est">{{ t('agent.usage.estimatedTag') }}</span>
          </div>
        </div>
      </template>
      <div v-if="session.running && !session.streaming" class="agent-thinking" role="status">
        <span class="agent-dot"></span><span class="agent-dot"></span><span class="agent-dot"></span>
        <span>{{ t('agent.thinking') }}</span>
      </div>
    </div>
    <p v-if="errorText" class="agent-error" role="alert">{{ errorText }}</p>
    <div v-if="session.confirm" class="agent-confirm" role="alertdialog" aria-live="assertive" :aria-label="session.confirm.title">
      <div class="agent-confirm-head">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/></svg>
        <span class="agent-confirm-title">{{ confirmHeading }}</span>
        <span v-if="confirmBadge" class="agent-confirm-risk" :data-level="confirmBadgeLevel">{{ confirmBadge }}</span>
        <span v-if="confirmOriginHost" class="agent-confirm-origin" :title="session.confirm.origin">{{ confirmOriginHost }}</span>
      </div>
      <p v-if="confirmMore" class="agent-confirm-queue">{{ confirmMore }}</p>
      <p class="agent-confirm-message">{{ confirmMessageText }}</p>
      <ul v-if="confirmCategories.length" class="agent-confirm-categories">
        <li v-for="item in confirmCategories" :key="item.id">
          <span>{{ item.label }}</span>
          <span class="agent-confirm-count">×{{ item.count }}</span>
        </li>
      </ul>
      <pre v-if="session.confirm.detail" class="agent-confirm-detail">{{ session.confirm.detail }}</pre>
      <code v-if="confirmArgsSummary" class="agent-confirm-args" :title="confirmArgsSummary">{{ confirmArgsSummary }}</code>
      <p v-if="session.confirm.alwaysConfirm" class="agent-confirm-hint">{{ t('agent.confirm.alwaysConfirmHint') }}</p>
      <div class="agent-confirm-actions">
        <button type="button" class="agent-confirm-btn is-deny" :title="session.confirm.denyLabel || t('agent.confirm.deny')" :aria-label="session.confirm.denyLabel || t('agent.confirm.deny')" @click="answerConfirm('deny')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
        <button v-if="confirmCanSession" type="button" class="agent-confirm-btn is-grant" :title="t('agent.confirm.allowSession')" :aria-label="t('agent.confirm.allowSession')" @click="answerConfirm('allow-session')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        </button>
        <button v-if="confirmCanSite" type="button" class="agent-confirm-btn is-grant" :title="t('agent.confirm.allowSite')" :aria-label="t('agent.confirm.allowSite')" @click="answerConfirm('allow-site')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>
        </button>
        <template v-if="confirmIsEgress">
          <button v-if="session.confirm.allowRaw" type="button" class="agent-confirm-btn is-raw" :title="t('agent.confirm.sendRaw')" :aria-label="t('agent.confirm.sendRaw')" @click="answerConfirm('allow-raw')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/></svg>
          </button>
          <button type="button" class="agent-confirm-btn is-allow" :title="t('agent.confirm.sendRedacted')" :aria-label="t('agent.confirm.sendRedacted')" @click="answerConfirm('allow-redacted')">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>
          </button>
        </template>
        <button v-else type="button" class="agent-confirm-btn is-allow" :title="t('agent.confirm.allowOnce')" :aria-label="t('agent.confirm.allowOnce')" @click="answerConfirm('allow')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
        </button>
      </div>
    </div>
    <div v-if="session.page || selectionChip" class="agent-chips">
      <div v-if="session.page" class="agent-chip" :data-pinned="pagePinned">
        <button
          type="button"
          class="agent-chip-main"
          :title="pagePinned ? t('agent.chip.pinned') : t('agent.chip.unpinned')"
          :aria-label="pagePinned ? t('agent.chip.pinned') : t('agent.chip.unpinned')"
          :aria-pressed="pagePinned"
          @click="pagePinned = !pagePinned"
        >
          <svg v-if="pagePinned" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>
          <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/></svg>
          <span class="agent-chip-kind">{{ t('agent.chip.page') }}</span>
          <span class="agent-chip-text">{{ pageChipLabel }}</span>
        </button>
      </div>
      <div v-if="selectionChip" class="agent-chip" :data-pinned="selectionPinned">
        <button
          type="button"
          class="agent-chip-main"
          :title="selectionPinned ? t('agent.chip.pinned') : t('agent.chip.unpinned')"
          :aria-label="selectionPinned ? t('agent.chip.pinned') : t('agent.chip.unpinned')"
          :aria-pressed="selectionPinned"
          @click="selectionPinned = !selectionPinned"
        >
          <svg v-if="selectionPinned" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>
          <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/></svg>
          <span class="agent-chip-kind">{{ t('agent.chip.selection') }}</span>
          <span class="agent-chip-text">{{ selectionChip.preview }}</span>
        </button>
        <button type="button" class="agent-chip-remove" :title="t('agent.chip.remove')" :aria-label="t('agent.chip.remove')" @click="clearSelection">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>
    </div>
    <form class="agent-composer" @submit.prevent="submit">
      <textarea
        ref="inputRef"
        v-model="draft"
        class="agent-input"
        rows="1"
        :placeholder="props.variant === 'home' ? t('home.agent.placeholder') : t('agent.placeholder')"
        :aria-label="props.variant === 'home' ? t('home.agent.placeholder') : t('agent.placeholder')"
        :style="inputStyle"
        @input="resizeInput"
        @keydown="onKeydown"
      ></textarea>
      <button v-if="session.running" type="button" class="agent-send" :title="t('agent.stop')" :aria-label="t('agent.stop')" @click="stop">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="12" height="12" x="6" y="6" rx="1"/></svg>
      </button>
      <button v-else type="submit" class="agent-send" :title="t('agent.send')" :aria-label="t('agent.send')" :disabled="!draft.trim()">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.714 3.048a.498.498 0 0 0-.683.627l2.843 7.627a2 2 0 0 1 0 1.396l-2.842 7.627a.498.498 0 0 0 .682.627l18-8.5a.5.5 0 0 0 0-.904z"/><path d="M6 12h16"/></svg>
      </button>
    </form>
    <div v-if="props.variant === 'home' && !session.messages.length" class="agent-home-suggestions">
      <button v-for="item in suggestions" :key="item" type="button" class="agent-suggestion" @click="useSuggestion(item)">{{ item }}</button>
    </div>
    <div v-if="drawer" class="agent-drawer">
      <template v-if="drawer === 'history'">
        <div class="agent-drawer-head">
          <button type="button" class="icon" :title="t('agent.back')" :aria-label="t('agent.back')" @click="drawer = ''">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>
          </button>
          <span class="agent-drawer-title">{{ t('agent.historyTitle') }}</span>
          <button type="button" class="icon" :disabled="session.running" :title="t('agent.newChat')" :aria-label="t('agent.newChat')" @click="newChat">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
          </button>
        </div>
        <div class="agent-drawer-body">
          <p v-if="!session.conversations.length" class="agent-drawer-empty">{{ t('agent.historyEmpty') }}</p>
          <div v-for="conv in session.conversations" :key="conv.id" class="agent-conv" :data-active="conv.id === session.currentId">
            <input
              v-if="renamingId === conv.id"
              v-model="renameDraft"
              class="agent-conv-rename"
              maxlength="80"
              :aria-label="t('agent.rename')"
              @keydown.enter.prevent="commitRename(conv)"
              @keydown.esc="renamingId = ''"
              @blur="commitRename(conv)"
            />
            <template v-else>
              <button type="button" class="agent-conv-main" :disabled="session.running" @click="openChat(conv)">
                <span class="agent-conv-title">{{ conv.title || t('agent.untitled') }}</span>
                <span class="agent-conv-meta">{{ formatTime(conv.updatedAt) }} · {{ conv.count }}<template v-if="conv.tokens"> · {{ formatTokens(conv.tokens) }}</template></span>
              </button>
              <button type="button" class="icon agent-row-action" :title="t('agent.rename')" :aria-label="t('agent.rename')" @click="startRename(conv)">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
              </button>
              <button type="button" class="icon agent-row-action" :title="t('agent.delete')" :aria-label="t('agent.delete')" :disabled="session.running && conv.id === session.currentId" @click="removeChat(conv)">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </template>
          </div>
        </div>
      </template>
      <template v-else>
        <div class="agent-drawer-head">
          <button type="button" class="icon" :title="t('agent.back')" :aria-label="t('agent.back')" @click="closeSkillStep">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>
          </button>
          <span class="agent-drawer-title">{{ skillForm ? (skillForm.id ? t('agent.skillEdit') : t('agent.skillNew')) : t('agent.skillsTitle') }}</span>
          <button v-if="!skillForm" type="button" class="icon" :title="t('agent.skillNew')" :aria-label="t('agent.skillNew')" @click="editSkill()">
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
          </button>
        </div>
        <div v-if="skillForm" class="agent-skill-form">
          <label class="agent-field">
            <span>{{ t('agent.skillName') }}</span>
            <input v-model="skillForm.name" maxlength="80" :placeholder="t('agent.skillNamePlaceholder')" />
          </label>
          <label class="agent-field">
            <span>{{ t('agent.skillSites') }}</span>
            <textarea v-model="skillForm.sites" rows="2" :placeholder="t('agent.skillSitesPlaceholder')"></textarea>
            <small>{{ t('agent.skillSitesHint') }}</small>
          </label>
          <label class="agent-field">
            <span>{{ t('agent.skillDescription') }}</span>
            <input v-model="skillForm.description" maxlength="400" :placeholder="t('agent.skillDescriptionPlaceholder')" />
          </label>
          <label class="agent-field">
            <span>{{ t('agent.skillInstructions') }}</span>
            <textarea v-model="skillForm.instructions" rows="6" :placeholder="t('agent.skillInstructionsPlaceholder')"></textarea>
          </label>
          <label class="agent-check">
            <input v-model="skillForm.enabled" type="checkbox" />
            <span>{{ t('agent.skillEnabled') }}</span>
          </label>
          <p v-if="skillError" class="agent-skill-error" role="alert">{{ skillError }}</p>
          <div class="agent-form-actions">
            <button type="button" class="agent-btn-primary" @click="saveSkillForm">{{ t('agent.skillSave') }}</button>
            <button type="button" class="agent-btn" @click="skillForm = null">{{ t('agent.skillCancel') }}</button>
          </div>
        </div>
        <div v-else class="agent-drawer-body">
          <p v-if="!session.skills.length" class="agent-drawer-empty">{{ t('agent.skillsEmpty') }}</p>
          <div v-for="skill in session.skills" :key="skill.id" class="agent-skill" :data-enabled="skill.enabled">
            <div class="agent-skill-top">
              <button type="button" class="agent-switch" role="switch" :aria-checked="skill.enabled" :aria-label="t('agent.skillEnabled')" :title="t('agent.skillEnabled')" @click="toggleSkill(skill)">
                <span class="agent-switch-dot"></span>
              </button>
              <span class="agent-skill-name">{{ skill.name }}</span>
              <button type="button" class="icon agent-row-action" :title="t('agent.skillEdit')" :aria-label="t('agent.skillEdit')" @click="editSkill(skill)">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
              </button>
              <button type="button" class="icon agent-row-action" :title="t('agent.delete')" :aria-label="t('agent.delete')" @click="removeSkill(skill)">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
            <p v-if="skill.description" class="agent-skill-desc">{{ skill.description }}</p>
            <p class="agent-skill-sites">{{ skill.sites.length ? skill.sites.join(' · ') : t('agent.skillNoSites') }}</p>
          </div>
        </div>
      </template>
    </div>
    <ConfirmDialog
      v-if="deleteDialog"
      :title="deleteDialog.title"
      :message="deleteDialog.message"
      :subject="deleteDialog.subject"
      :meta="deleteDialog.meta"
      :confirm-label="deleteDialog.confirmLabel"
      :cancel-label="deleteDialog.cancelLabel"
      :busy="deleting"
      contained
      @confirm="confirmDelete"
      @cancel="cancelDelete"
    />
  </div>
</template>

<style scoped>
.agent-panel {
  position: relative; display: flex; flex-direction: column;
  width: 100%; height: 100%; min-width: 0; min-height: 0;
  background: var(--canvas); overflow: hidden; container-type: inline-size;
}
.agent-panel.is-home { background: transparent; }
.agent-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none; height: 46px; padding: 0 8px 0 14px; border-bottom: 1px solid var(--line); }
.agent-head-main { display: flex; align-items: center; gap: 10px; flex: none; min-width: 0; }
.agent-heading { display: flex; align-items: center; gap: 7px; flex: none; color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 600; }
.agent-heading .lucide-icon { width: 17px; height: 17px; color: var(--green); }
.agent-head-actions { display: flex; align-items: center; justify-content: flex-end; gap: 2px; flex: 1; min-width: 0; }
.icon { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 7px; color: var(--muted); }
.icon:not(:disabled):hover { background: var(--hover); color: var(--text); }
.icon:disabled { opacity: .45; cursor: default; }
.icon[aria-expanded="true"] { background: var(--hover); color: var(--green); }
.icon .lucide-icon { width: 16px; height: 16px; stroke-width: 1.8; }
@container (max-width: 380px) {
  .agent-ring-text { display: none; }
}
@container (max-width: 330px) {
  .agent-heading span { display: none; }
  .agent-head { padding-left: 8px; gap: 6px; }
  .agent-head-main { gap: 6px; }
  .agent-head-actions { gap: 1px; }
  .agent-mode-btn { width: 24px; }
  .agent-head .icon { width: 26px; }
}
.agent-context { display: flex; align-items: center; gap: 6px; flex: none; padding: 7px 14px; border-bottom: 1px solid var(--line); background: var(--surface); color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; }
.agent-context .lucide-icon { flex: none; width: 13px; height: 13px; }
.agent-context-title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.agent-context-host { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-context-empty { color: var(--muted); }
.agent-degradebar { display: flex; align-items: center; flex: none; padding: 5px 12px; border-bottom: 1px solid var(--line); background: var(--canvas); }
.agent-mode-switch { display: inline-flex; align-items: center; gap: 2px; flex: none; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
.agent-mode-btn { display: grid; place-items: center; width: 26px; height: 22px; padding: 0; border-radius: 6px; color: var(--muted); transition: background .15s ease, color .15s ease; }
.agent-mode-btn .lucide-icon { width: 14px; height: 14px; stroke-width: 1.8; }
.agent-mode-btn:not(:disabled):hover { background: var(--hover); color: var(--text); }
.agent-mode-btn:disabled { cursor: default; opacity: .55; }
.agent-mode-btn.is-active { background: var(--subtle); color: var(--green); }
.agent-mode-btn.is-active:disabled { opacity: 1; }
.agent-degrade { display: inline-flex; align-items: center; gap: 4px; flex: 0 1 auto; min-width: 0; padding: 2px 7px; border: 1px solid light-dark(#e0b252, #7a5a1f); border-radius: 999px; background: light-dark(#fdf3e1, #3a3020); color: light-dark(#b7791f, #e0b252); font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1.5; cursor: default; }
.agent-degrade .lucide-icon { flex: none; width: 12px; height: 12px; }
.agent-degrade-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-metrics { display: flex; flex-direction: column; gap: 6px; flex: none; padding: 7px 14px; border-bottom: 1px solid var(--line); background: var(--surface); color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1.5; font-variant-numeric: tabular-nums; }
.agent-metrics-row { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; }
.agent-metric { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.agent-metric .lucide-icon { flex: none; width: 12px; height: 12px; }
.agent-metric-label { color: var(--muted); }
.agent-metric-value { color: var(--text); }
.agent-budget { display: flex; flex-direction: column; gap: 4px; }
.agent-budget-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.agent-budget-title { flex: none; color: var(--muted); }
.agent-budget-count { min-width: 0; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-budget-bar { position: relative; height: 4px; border-radius: 999px; background: var(--field); overflow: hidden; }
.agent-budget-fill { display: block; height: 100%; border-radius: 999px; background: var(--green); transition: width .2s ease; }
.agent-budget[data-status="warn"] .agent-budget-fill { background: light-dark(#b7791f, #e0b252); }
.agent-budget[data-status="warn"] .agent-budget-count { color: light-dark(#b7791f, #e0b252); }
.agent-budget[data-status="exceeded"] .agent-budget-fill { background: var(--danger); }
.agent-budget[data-status="exceeded"] .agent-budget-count { color: var(--danger); }
.agent-budget-banner { display: flex; align-items: flex-start; gap: 6px; padding: 7px 8px; border: 1px solid var(--danger); border-radius: 8px; background: var(--danger-bg); color: var(--danger); }
.agent-budget-banner > .lucide-icon { flex: none; width: 14px; height: 14px; margin-top: 1px; }
.agent-budget-banner-text { flex: 1; min-width: 0; font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; overflow-wrap: anywhere; }
.agent-budget-banner-actions { display: flex; flex: none; gap: 4px; }
.agent-budget-btn { display: grid; place-items: center; width: 26px; height: 24px; padding: 0; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--muted); }
.agent-budget-btn .lucide-icon { width: 13px; height: 13px; }
.agent-budget-btn:not(:disabled):hover { background: var(--hover); color: var(--text); }
.agent-budget-btn:disabled { opacity: .55; cursor: default; }
.agent-budget-btn.is-continue:not(:disabled):hover { border-color: var(--green); color: var(--green); }
.agent-budget-btn.is-stop:not(:disabled):hover { border-color: var(--danger); color: var(--danger); }
.agent-chips { display: flex; flex-wrap: wrap; gap: 6px; flex: none; padding: 8px 12px 2px; border-top: 1px solid var(--line); background: var(--canvas); }
.agent-chip { display: inline-flex; align-items: center; max-width: 100%; min-width: 0; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); color: var(--muted); overflow: hidden; }
.agent-chip[data-pinned="false"] { border-style: dashed; opacity: .72; }
.agent-chip-main { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; padding: 3px 8px; color: inherit; font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1.5; text-align: left; }
.agent-chip-main:hover { background: var(--hover); color: var(--text); }
.agent-chip-main .lucide-icon { flex: none; width: 12px; height: 12px; }
.agent-chip[data-pinned="true"] .agent-chip-main .lucide-icon { color: var(--green); }
.agent-chip-kind { flex: none; color: var(--muted); }
.agent-chip-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.agent-chip-remove { display: grid; place-items: center; flex: none; width: 22px; height: 22px; border-left: 1px solid var(--line); color: var(--muted); }
.agent-chip-remove:hover { background: var(--danger-bg); color: var(--danger); }
.agent-chip-remove .lucide-icon { width: 12px; height: 12px; }
.agent-chips + .agent-composer { border-top: 0; }
.agent-messages { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; padding: 14px 14px 10px; scrollbar-width: thin; scrollbar-color: var(--line) transparent; }
.agent-empty { margin: auto 0; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 20px 6px; text-align: center; }
.agent-empty-icon { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 12px; background: var(--subtle); color: var(--green); }
.agent-empty-icon .lucide-icon { width: 24px; height: 24px; }
.agent-empty h2 { margin: 4px 0 0; color: var(--text); font-size: calc(15px * var(--ui-font-scale, 1)); font-weight: 600; }
.agent-empty p { margin: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.75; }
.agent-suggestions { display: flex; flex-direction: column; gap: 6px; width: 100%; margin-top: 10px; }
.agent-suggestion { padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); text-align: left; }
.agent-suggestion:hover { background: var(--hover); color: var(--green); }
.agent-message { display: flex; flex-direction: column; min-width: 0; }
.agent-message.is-user { align-self: flex-end; max-width: 88%; }
.agent-bubble { padding: 8px 11px; border-radius: 12px 12px 4px 12px; background: var(--subtle); color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.65; overflow-wrap: anywhere; }
.agent-message.is-assistant { align-self: stretch; gap: 8px; }
.agent-text { color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.75; overflow-wrap: anywhere; }
.agent-md :deep(pre) { margin: 8px 0; padding: 9px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font-family: Consolas, "Courier New", monospace; font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; white-space: pre; overflow-x: auto; }
.agent-md :deep(code) { padding: 1px 4px; border-radius: 4px; background: var(--subtle); font-family: Consolas, "Courier New", monospace; font-size: calc(12px * var(--ui-font-scale, 1)); }
.agent-md :deep(pre code) { padding: 0; background: transparent; }
.agent-md :deep(strong) { font-weight: 600; }
.agent-md :deep(> :first-child) { margin-top: 0; }
.agent-md :deep(> :last-child) { margin-bottom: 0; }
.agent-md :deep(p) { margin: 0 0 8px; }
.agent-md :deep(h1), .agent-md :deep(h2), .agent-md :deep(h3), .agent-md :deep(h4), .agent-md :deep(h5), .agent-md :deep(h6) { margin: 12px 0 6px; font-weight: 600; line-height: 1.45; }
.agent-md :deep(h1) { font-size: calc(17px * var(--ui-font-scale, 1)); }
.agent-md :deep(h2) { font-size: calc(15px * var(--ui-font-scale, 1)); }
.agent-md :deep(h3) { font-size: calc(14px * var(--ui-font-scale, 1)); }
.agent-md :deep(h4), .agent-md :deep(h5), .agent-md :deep(h6) { font-size: calc(13px * var(--ui-font-scale, 1)); }
.agent-md :deep(ul), .agent-md :deep(ol) { margin: 0 0 8px; padding-left: 20px; }
.agent-md :deep(li) { margin: 2px 0; }
.agent-md :deep(li > ul), .agent-md :deep(li > ol) { margin: 2px 0 0; }
.agent-md :deep(li > p) { margin: 0 0 4px; }
.agent-md :deep(blockquote) { margin: 8px 0; padding: 2px 0 2px 10px; border-left: 3px solid var(--line); color: var(--muted); }
.agent-md :deep(hr) { margin: 10px 0; border: 0; border-top: 1px solid var(--line); }
.agent-md :deep(a) { color: var(--green); text-decoration: underline; text-underline-offset: 2px; }
.agent-md :deep(a:hover) { color: var(--primary-hover); }
.agent-md :deep(.md-table) { margin: 8px 0; max-width: 100%; overflow-x: auto; }
.agent-md :deep(table) { border-collapse: collapse; font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; }
.agent-md :deep(th), .agent-md :deep(td) { padding: 5px 8px; border: 1px solid var(--line); text-align: left; vertical-align: top; }
.agent-md :deep(th) { background: var(--surface); font-weight: 600; white-space: nowrap; }
.agent-md :deep(.tok-comment) { color: light-dark(#7b8478, #8b998e); font-style: italic; }
.agent-md :deep(.tok-keyword) { color: light-dark(#8a3fa0, #cba6e3); }
.agent-md :deep(.tok-string) { color: light-dark(#2e6b45, #a3d1a8); }
.agent-md :deep(.tok-number), .agent-md :deep(.tok-literal) { color: light-dark(#a35a1c, #e3b27c); }
.agent-md :deep(.tok-tag), .agent-md :deep(.tok-property) { color: light-dark(#2f6f9f, #8fc0e8); }
.agent-md :deep(.tok-attr) { color: light-dark(#8a6d1f, #e2c97a); }
.agent-text.is-streaming::after { content: ""; display: inline-block; width: 2px; height: 1em; margin-left: 2px; vertical-align: -0.15em; background: var(--green); animation: agent-caret 1s step-end infinite; }
@keyframes agent-caret { 50% { opacity: 0; } }
.agent-tool { border: 1px solid var(--line); border-radius: 9px; background: var(--surface); overflow: hidden; }
.agent-tool-head { display: flex; align-items: center; gap: 7px; width: 100%; padding: 7px 9px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); text-align: left; }
.agent-tool-head:hover { background: var(--hover); }
.agent-tool-state { display: grid; place-items: center; flex: none; width: 16px; height: 16px; color: var(--muted); }
.agent-tool-state .lucide-icon { width: 14px; height: 14px; }
.agent-tool[data-status="running"] .agent-tool-state { color: var(--green); }
.agent-tool[data-status="running"] .agent-tool-state .lucide-icon { animation: agent-spin 1s linear infinite; }
.agent-tool[data-error="true"] .agent-tool-state { color: var(--danger); }
.agent-tool-name { flex: none; color: var(--text); font-weight: 600; }
.agent-tool-args { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: Consolas, "Courier New", monospace; font-size: calc(11px * var(--ui-font-scale, 1)); }
.agent-tool-chevron { flex: none; width: 13px; height: 13px; transition: transform .15s ease; }
.agent-tool-head[aria-expanded="true"] .agent-tool-chevron { transform: rotate(180deg); }
.agent-tool-result { margin: 0; padding: 9px 10px; border-top: 1px solid var(--line); background: var(--input); color: var(--text); font-family: Consolas, "Courier New", monospace; font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 180px; overflow: auto; }
.agent-thinking { display: flex; align-items: center; gap: 4px; padding: 2px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.agent-thinking span:last-child { margin-left: 4px; }
.agent-dot { width: 4px; height: 4px; border-radius: 50%; background: var(--muted); animation: agent-bounce 1.2s ease-in-out infinite; }
.agent-dot:nth-child(2) { animation-delay: .15s; }
.agent-dot:nth-child(3) { animation-delay: .3s; }
@keyframes agent-bounce { 0%, 60%, 100% { opacity: .3; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-3px); } }
@keyframes agent-spin { to { transform: rotate(360deg); } }
.agent-usage { display: flex; align-items: center; gap: 8px; padding: 0 2px; color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1.4; font-variant-numeric: tabular-nums; }
.agent-usage-est { opacity: .75; }
.agent-ring { display: inline-flex; align-items: center; gap: 4px; flex: none; margin-right: 4px; padding: 2px 4px; border-radius: 7px; color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1; font-variant-numeric: tabular-nums; }
.agent-ring:hover { background: var(--hover); }
.agent-ring svg { flex: none; width: 16px; height: 16px; transform: rotate(-90deg); }
.agent-ring circle { fill: none; stroke-width: 2.6; }
.agent-ring-track { stroke: var(--field); }
.agent-ring-value { stroke: var(--green); stroke-linecap: round; transition: stroke-dashoffset .25s ease; }
.agent-ring[data-level="warn"] .agent-ring-value { stroke: light-dark(#b7791f, #e0b252); }
.agent-ring[data-level="high"] .agent-ring-value { stroke: var(--danger); }
.agent-ring-text { color: var(--muted); }
.agent-ring[data-level="warn"] .agent-ring-text { color: light-dark(#b7791f, #e0b252); }
.agent-ring[data-level="high"] .agent-ring-text { color: var(--danger); }
.agent-error { flex: none; margin: 0; padding: 8px 14px; border-top: 1px solid var(--line); background: var(--danger-bg); color: var(--danger); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; overflow-wrap: anywhere; }
.agent-confirm { flex: none; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-top: 1px solid var(--line); background: var(--surface); }
.agent-confirm-head { display: flex; align-items: center; gap: 6px; color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); }
.agent-confirm-head .lucide-icon { flex: none; width: 15px; height: 15px; color: light-dark(#b7791f, #e0b252); }
.agent-confirm-title { color: var(--text); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-confirm-risk { flex: none; padding: 1px 6px; border-radius: 999px; background: var(--subtle); color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1.5; white-space: nowrap; }
.agent-confirm-risk[data-level="R2"], .agent-confirm-risk[data-level="L2"] { background: light-dark(#fdf3e1, #3a3020); color: light-dark(#b7791f, #e0b252); }
.agent-confirm-risk[data-level="R3"], .agent-confirm-risk[data-level="L3"] { background: var(--danger-bg); color: var(--danger); }
.agent-confirm-origin { flex: 0 1 auto; min-width: 0; margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); }
.agent-confirm-queue { margin: 0; color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; }
.agent-confirm-message { margin: 0; color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.6; overflow-wrap: anywhere; }
.agent-confirm-categories { display: flex; flex-wrap: wrap; gap: 4px 6px; margin: 0; padding: 0; list-style: none; }
.agent-confirm-categories li { display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 999px; background: var(--subtle); color: var(--text); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.6; }
.agent-confirm-count { color: var(--muted); font-variant-numeric: tabular-nums; }
.agent-confirm-detail { margin: 0; padding: 7px 9px; max-height: 140px; overflow: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--input); color: var(--text); font-family: Consolas, "Courier New", monospace; font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.agent-confirm-args { display: block; padding: 4px 7px; border-radius: 6px; background: var(--input); color: var(--muted); font-family: Consolas, "Courier New", monospace; font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agent-confirm-hint { margin: 0; color: light-dark(#b7791f, #e0b252); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; }
.agent-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }
.agent-confirm-btn { display: grid; place-items: center; width: 34px; height: 30px; border: 1px solid var(--line); border-radius: 8px; }
.agent-confirm-btn .lucide-icon { width: 16px; height: 16px; }
.agent-confirm-btn.is-deny { background: var(--surface); color: var(--muted); }
.agent-confirm-btn.is-deny:hover { background: var(--hover); color: var(--text); }
.agent-confirm-btn.is-grant { background: var(--surface); color: var(--muted); }
.agent-confirm-btn.is-grant:hover { background: var(--hover); color: var(--text); }
.agent-confirm-btn.is-raw { background: var(--surface); border-color: light-dark(#e0b252, #7a5a1f); color: light-dark(#b7791f, #e0b252); }
.agent-confirm-btn.is-raw:hover { background: var(--hover); }
.agent-confirm-btn.is-allow { background: var(--primary); border-color: transparent; color: #fff; }
.agent-confirm-btn.is-allow:hover { background: var(--primary-hover); }
.agent-composer { display: flex; align-items: flex-end; gap: 6px; flex: none; padding: 10px 12px 12px; border-top: 1px solid var(--line); background: var(--canvas); }
.agent-input { flex: 1; min-width: 0; max-height: 140px; resize: none; overflow-y: hidden; padding: 9px 11px; border: 1px solid var(--line); border-radius: 10px; background: var(--input); color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.55; }
.agent-input::-webkit-scrollbar { width: 5px; }
.agent-input::-webkit-scrollbar-track { background: transparent; }
.agent-input::-webkit-scrollbar-thumb { border-radius: 3px; background: var(--line); }
.agent-input::-webkit-scrollbar-thumb:hover { background: var(--muted); }
.agent-input:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.agent-input::placeholder { color: var(--placeholder); }
.agent-send { display: grid; place-items: center; flex: none; width: 34px; height: 34px; border-radius: 9px; background: var(--primary); color: #fff; }
.agent-send:not(:disabled):hover { background: var(--primary-hover); }
.agent-send:disabled { background: var(--field); color: var(--muted); opacity: .6; }
.agent-send .lucide-icon { width: 17px; height: 17px; }
.agent-drawer { position: absolute; top: 46px; left: 0; right: 0; bottom: 0; z-index: 5; display: flex; flex-direction: column; background: var(--canvas); }
.agent-drawer-head { display: flex; align-items: center; gap: 6px; flex: none; height: 42px; padding: 0 8px; border-bottom: 1px solid var(--line); }
.agent-drawer-title { flex: 1; min-width: 0; color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-drawer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 4px; scrollbar-width: thin; }
.agent-drawer-empty { margin: 24px 8px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; text-align: center; }
.agent-conv { display: flex; align-items: center; gap: 2px; border-radius: 8px; }
.agent-conv[data-active="true"] { background: var(--subtle); }
.agent-conv:hover { background: var(--hover); }
.agent-conv-main { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; flex: 1; min-width: 0; padding: 7px 8px; text-align: left; }
.agent-conv-main:disabled { opacity: .55; cursor: default; }
.agent-conv-title { width: 100%; color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-conv-meta { color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); }
.agent-conv-rename { flex: 1; min-width: 0; height: 30px; padding: 0 8px; border: 1px solid var(--focus); border-radius: 7px; background: var(--input); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); }
.agent-row-action { width: 26px; height: 26px; opacity: .7; }
.agent-row-action:hover { opacity: 1; }
.agent-row-action .lucide-icon { width: 14px; height: 14px; }
.agent-skill-form { flex: 1; min-height: 0; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; scrollbar-width: thin; }
.agent-field { display: flex; flex-direction: column; gap: 4px; color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); }
.agent-field input, .agent-field textarea { width: 100%; padding: 7px 9px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.55; resize: vertical; }
.agent-field input:focus-visible, .agent-field textarea:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.agent-field small { color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1.5; }
.agent-check { display: flex; align-items: center; gap: 6px; color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); }
.agent-skill-error { margin: 0; color: var(--danger); font-size: calc(12px * var(--ui-font-scale, 1)); }
.agent-form-actions { display: flex; gap: 8px; }
.agent-btn, .agent-btn-primary { height: 30px; padding: 0 12px; border-radius: 8px; font-size: calc(12px * var(--ui-font-scale, 1)); }
.agent-btn { border: 1px solid var(--line); background: var(--surface); color: var(--text); }
.agent-btn:hover { background: var(--hover); }
.agent-btn-primary { background: var(--primary); color: #fff; }
.agent-btn-primary:hover { background: var(--primary-hover); }
.agent-skill { display: flex; flex-direction: column; gap: 3px; padding: 8px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface); }
.agent-skill[data-enabled="false"] { opacity: .62; }
.agent-skill-top { display: flex; align-items: center; gap: 6px; }
.agent-skill-name { flex: 1; min-width: 0; color: var(--text); font-size: calc(12px * var(--ui-font-scale, 1)); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-switch { position: relative; flex: none; width: 26px; height: 15px; border-radius: 10px; background: var(--field); transition: background .15s ease; }
.agent-switch[aria-checked="true"] { background: var(--green); }
.agent-switch-dot { position: absolute; top: 2px; left: 2px; width: 11px; height: 11px; border-radius: 50%; background: #fff; transition: transform .15s ease; }
.agent-switch[aria-checked="true"] .agent-switch-dot { transform: translateX(11px); }
.agent-skill-desc { margin: 0; color: var(--text); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.6; }
.agent-skill-sites { margin: 0; color: var(--muted); font-size: calc(10px * var(--ui-font-scale, 1)); line-height: 1.5; overflow-wrap: anywhere; }
/* 新标签页内嵌对话（variant="home"）：参考 DeepSeek 首页的居中标题 + 大输入框 + 推荐问题布局。 */
.agent-panel.is-home .agent-head { height: 52px; padding: 0 10px 0 18px; border-bottom-color: color-mix(in srgb, var(--line) 65%, transparent); }
.agent-panel.is-home.is-empty .agent-head { position: absolute; top: 0; left: 0; right: 0; z-index: 3; border-bottom-color: transparent; }
.agent-panel.is-home .agent-heading { font-size: calc(14px * var(--ui-font-scale, 1)); }
.agent-panel.is-home .agent-heading .lucide-icon { width: 18px; height: 18px; }
.agent-panel.is-home .agent-context,
.agent-panel.is-home .agent-metrics { align-self: center; width: calc(100% - 32px); max-width: 760px; padding-left: 2px; padding-right: 2px; border-bottom-color: transparent; background: transparent; }
.agent-panel.is-home .agent-messages { align-self: center; width: 100%; max-width: 820px; padding: 22px 28px 16px; gap: 14px; }
.agent-panel.is-home.is-empty { justify-content: center; padding-top: 52px; }
.agent-panel.is-home.is-empty .agent-context { display: none; }
.agent-panel.is-home.is-empty .agent-messages { flex: none; overflow: visible; padding: 0 16px 14px; }
.agent-panel.is-home .agent-empty { gap: 10px; padding: 0 12px 8px; }
.agent-panel.is-home .agent-empty h2 { margin: 0; font-size: calc(30px * var(--ui-font-scale, 1)); font-weight: 600; letter-spacing: .01em; }
.agent-panel.is-home .agent-empty p { max-width: 480px; font-size: calc(14px * var(--ui-font-scale, 1)); line-height: 1.8; }
.agent-panel.is-home .agent-composer { align-self: center; width: calc(100% - 32px); max-width: 760px; margin: 0 0 14px; padding: 11px 11px 9px 14px; gap: 8px; border: 1px solid var(--home-line); border-radius: 20px; background: var(--surface); box-shadow: 0 8px 26px var(--shadow); transition: border-color .15s ease, box-shadow .15s ease; }
.agent-panel.is-home.is-empty .agent-composer { width: min(720px, 100%); max-width: 720px; margin-bottom: 0; padding: 12px 12px 10px 16px; border-radius: 22px; }
.agent-panel.is-home .agent-composer:focus-within { border-color: color-mix(in srgb, var(--green) 55%, var(--line)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--green) 12%, transparent), 0 8px 26px var(--shadow); }
.agent-panel.is-home .agent-input { min-height: 42px; padding: 5px 2px; border: 0; border-radius: 10px; background: transparent; font-size: calc(15px * var(--ui-font-scale, 1)); line-height: 1.6; max-height: 170px; }
.agent-panel.is-home .agent-input:focus-visible { outline: none; }
.agent-panel.is-home .agent-send { width: 36px; height: 36px; border-radius: 50%; }
.agent-panel.is-home .agent-send .lucide-icon { width: 17px; height: 17px; }
.agent-panel.is-home .agent-home-suggestions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; flex: none; align-self: center; width: min(720px, 100%); padding: 16px 12px 6px; }
.agent-panel.is-home .agent-home-suggestions .agent-suggestion { padding: 8px 14px; border-radius: 999px; font-size: calc(12px * var(--ui-font-scale, 1)); text-align: center; background: var(--home-glow); }
.agent-panel.is-home .agent-home-suggestions .agent-suggestion:hover { border-color: var(--shortcut-border); background: var(--hover); color: var(--green); }
.agent-panel.is-home .agent-message.is-user { max-width: 78%; }
.agent-panel.is-home .agent-bubble { padding: 9px 13px; font-size: calc(14px * var(--ui-font-scale, 1)); line-height: 1.7; }
.agent-panel.is-home .agent-text { font-size: calc(14px * var(--ui-font-scale, 1)); line-height: 1.8; }
.agent-panel.is-home .agent-md :deep(p) { margin: 0 0 10px; }
.agent-panel.is-home .agent-md :deep(pre) { padding: 11px 12px; font-size: calc(13px * var(--ui-font-scale, 1)); }
.agent-panel.is-home .agent-md :deep(code) { font-size: calc(13px * var(--ui-font-scale, 1)); }
.agent-panel.is-home .agent-md :deep(table) { font-size: calc(13px * var(--ui-font-scale, 1)); }
.agent-panel.is-home .agent-tool { background: color-mix(in srgb, var(--surface) 86%, transparent); }
.agent-panel.is-home .agent-tool-head { padding: 9px 11px; font-size: calc(13px * var(--ui-font-scale, 1)); }
.agent-panel.is-home .agent-chips { align-self: center; width: calc(100% - 32px); max-width: 760px; padding-left: 0; padding-right: 0; border-top: 0; background: transparent; }
.agent-panel.is-home .agent-confirm { align-self: center; width: calc(100% - 32px); max-width: 760px; margin-bottom: 10px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); box-shadow: 0 8px 26px var(--shadow); }
.agent-panel.is-home .agent-error { align-self: center; width: calc(100% - 32px); max-width: 760px; margin-bottom: 10px; border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent); border-radius: 12px; padding: 9px 14px; font-size: calc(13px * var(--ui-font-scale, 1)); }
.agent-panel.is-home .agent-drawer { top: 52px; background: var(--surface); }
.agent-panel.is-home .agent-drawer-head { height: 46px; padding: 0 12px; }
.agent-panel.is-home .agent-drawer-body { padding: 10px 12px; gap: 6px; }
.agent-panel.is-home .agent-conv-main { padding: 9px 10px; }
.agent-panel.is-home .agent-conv-title { font-size: calc(13px * var(--ui-font-scale, 1)); }

@media (prefers-reduced-motion: reduce) {
  .agent-dot, .agent-tool[data-status="running"] .agent-tool-state .lucide-icon, .agent-text.is-streaming::after { animation: none; }
  .agent-tool-chevron, .agent-switch, .agent-switch-dot, .agent-ring-value, .agent-mode-btn, .agent-budget-fill { transition: none; }
}
</style>
