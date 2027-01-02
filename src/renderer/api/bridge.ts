/// <reference types="vite/client" />

export type ThemeMode = 'system' | 'light' | 'dark';
export type BookmarkBarMode = 'home' | 'always' | 'never';
export type UiFontSize = 'small' | 'standard' | 'large';
export type TabBarPosition = 'top' | 'left';

export interface UiAppearance {
  font: string;
  size: UiFontSize;
  tabBarPosition: TabBarPosition;
  tabBarWidth?: number;
}

export interface ThemeState {
  mode: ThemeMode;
  dark: boolean;
  message: string;
}
export interface FontState {
  size: number;
  standard: string;
  serif: string;
  sansSerif: string;
  monospace: string;
  math: string;
  message: string;
}
export interface UiAppearanceState extends UiAppearance {
  message: string;
}

export interface ShortcutItem {
  id: string;
  group: string;
  accelerator: string;
  defaultAccelerator: string;
  customized: boolean;
}

export interface ShortcutState {
  items: ShortcutItem[];
  message: string;
}

export interface PerformanceState {
  hardwareAcceleration: boolean;
  hardwareAccelerationActive: boolean;
  backgroundThrottling: boolean;
  tabSleep: boolean;
  tabSleepMinutes: number;
  sleepingTabs: number;
  sleepingSavedMB: number;
  memoryMB: number;
  cpuPercent: number;
  processCount: number;
  cacheSize: number;
  cacheClearing: boolean;
  message: string;
  cacheMessage: string;
}

export type SecurityDnsMode = 'off' | 'automatic' | 'secure';
export type SecurityDnsProvider = 'cloudflare' | 'google' | 'quad9' | 'alidns' | 'dnspod' | 'custom';

export interface SecurityState {
  httpsFirst: boolean;
  dnsMode: SecurityDnsMode;
  dnsProvider: SecurityDnsProvider;
  dnsCustomUrl: string;
  sendDnt: boolean;
  blockThirdPartyCookies: boolean;
  clearOnExit: boolean;
  clearCacheOnExit: boolean;
  clearCookiesOnExit: boolean;
  clearHistoryOnExit: boolean;
  passwordAutofill: boolean;
  passwordSavePrompt: boolean;
  encryptionAvailable: boolean;
  savedPasswords: number;
  message: string;
}

export interface DefaultBrowserState {
  supported: boolean;
  isDefault: boolean;
  registered: boolean;
  readonly: boolean;
  ready: boolean;
  message: string;
}

export interface AboutState {
  version: string;
  githubUrl: string;
  autoCheck: boolean;
  status: string;
  latestVersion: string;
  releaseUrl: string;
  assetName: string;
  canInstall: boolean;
  progress: number;
  message: string;
}

export interface TabState {
  id: number;
  title: string;
  favicon?: string;
  muted: boolean;
  url: string;
  loading: boolean;
  error: string;
  back: boolean;
  forward: boolean;
  incognito: boolean;
  home?: boolean;
  sleeping?: boolean;
  sleepMemoryMB?: number;
  readerActive?: boolean;
  readerAvailable?: boolean;
  adblockCount: number;
}

export interface BookmarkItem {
  id?: string;
  url?: string;
  title: string;
  parentId?: string;
  favicon?: string;
  iconUrl?: string;
}

export interface PasswordSummary {
  id: string;
  origin: string;
  username: string;
}

export interface PasswordOfferState {
  origin: string;
  username: string;
}

export interface TopSite {
  url: string;
  title: string;
  favicon?: string;
}

export interface AgentModelOption {
  providerId: string;
  providerName: string;
  model: string;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  estimated?: boolean;
}

export interface AgentTaskBudget {
  maxInputTokens: number;
  used: number;
  remaining: number;
  ratio: number;
  status: 'ok' | 'warn' | 'exceeded' | string;
  warnRatio?: number;
  pauseRatio?: number;
}

export interface AgentBudgetState {
  task: AgentTaskBudget;
  lastRequestTokens: number;
  requestMaxInputTokens: number | null;
  lastPreprocessMs: number;
  lastContext: {
    tokens: number;
    dropped: string[];
    sections: Array<{ id: string; tokens: number; included: boolean; truncated: boolean; chars: number }>;
  } | null;
  lastRoute: { tools: string[]; hash: string; prefixHash: string } | null;
  trimmed: {
    removedTurns: number;
    foldedToolResults: number;
    truncatedSystem: boolean;
    truncatedMessages: number;
    droppedTools: string[];
  } | null;
}

export interface AgentContextUsage {
  tokens: number;
  window: number;
  rate: number;
  model: string;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: 'running' | 'done' | 'cancelled' | string;
  result: string;
  isError: boolean;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  usage?: AgentUsage;
  toolCalls?: AgentToolCall[];
}

export interface AgentPageInfo {
  url: string;
  title: string;
  loading: boolean;
}

export interface AgentConversation {
  id: string;
  title: string;
  updatedAt: number;
  count: number;
  tokens: number;
}

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  sites: string[];
  instructions: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgentConfirmCategory {
  id: string;
  labelKey?: string;
  count: number;
}

export interface AgentConfirmRequest {
  id: string;
  kind?: 'action' | 'egress';
  title: string;
  name: string;
  message: string;
  detail: string;
  allowLabel: string;
  denyLabel: string;
  risk?: 'R0' | 'R1' | 'R2' | 'R3' | null;
  egressLevel?: 'L0' | 'L1' | 'L2' | 'L3' | null;
  tool?: string | null;
  templateKey?: string | null;
  origin?: string;
  argsSummary?: string;
  alwaysConfirm?: boolean;
  persistable?: boolean;
  scopes?: string[];
  allowRaw?: boolean;
  categories?: AgentConfirmCategory[];
  queueLength?: number;
  createdAt?: number;
  expiresAt?: number | null;
}

export type AgentPolicyMode = 'strict' | 'standard';
export type AgentRuntimeMode = 'readonly' | 'standard' | 'agent';

// A8 运行模式能力边界（policy.caps）：字段全部可选，兼容尚未推送 caps 的主进程分支。
export interface AgentPolicyCaps {
  toolScope?: string;
  egressMaxLevel?: string;
  autoContextTokens?: number;
  memoryGranularity?: string;
  confirmMemory?: boolean;
  collect?: string;
  screenshot?: boolean;
  screenshotPrefetch?: boolean;
  [key: string]: unknown;
}

export interface AgentPolicyState {
  mode: AgentPolicyMode;
  runtimeMode: AgentRuntimeMode;
  caps?: AgentPolicyCaps;
  siteRules?: number;
  warning?: string;
}

// P4 自动降级状态：同时兼容 runtime-mode.js 的 snapshot（state/level 0|1|2/reason/reasons…）
// 与归一化包装（active/level 'none'|'soft'|'hard'）。
export interface AgentDegradeState {
  active?: boolean;
  state?: 'normal' | 'degraded' | string;
  level?: number | 'none' | 'soft' | 'hard' | string;
  reason?: string | null;
  reasons?: string[];
  preferPerformance?: boolean;
  autoCollect?: boolean;
  diffHistory?: boolean;
  bufferFactor?: number;
  screenshotPrefetch?: boolean;
  since?: number;
  reasonSince?: number;
  hardRulesIntact?: boolean;
  hardRules?: Record<string, boolean>;
  actions?: string[];
  transitions?: number;
  samplesSeen?: number;
  eventErrors?: number;
  disposed?: boolean;
  [key: string]: unknown;
}

// A9 工具调用 trace 摘要（仅统计与最近任务元信息，不含敏感正文）。
export interface AgentTraceState {
  runs?: number;
  lastTaskId?: string | null;
  lastTask?: unknown;
  [key: string]: unknown;
}

// A7 一等入口事件（主进程 'agent:entry' 推送）。
export type AgentEntryAction = 'ask' | 'summarize' | 'explain' | 'translate';

export interface AgentEntryPayload {
  action: AgentEntryAction;
  text: string;
}

// S13 权限中心：策略持久化配置（与 src/main/agent-policy-store.js 的归一化输出一致）。
export interface AgentSiteRule {
  action: 'allow' | 'confirm' | 'deny' | null;
  tools: Record<string, 'allow' | 'confirm' | 'deny'>;
  egress: 'allow' | 'confirm' | null;
}

export interface AgentPolicySettings {
  version: number;
  mode: AgentPolicyMode;
  switches: Record<string, boolean>;
  siteRules: Record<string, AgentSiteRule>;
  budgets: { taskMaxInputTokens: number };
  performance: { performanceFirst: boolean; autoCollection: boolean };
  degrade: { eventLoopDelaySustainedMs: number; sustainedSamples: number };
  updatedAt: number;
}

// policy-state 一并返回的契约边界（供设置页校验与展示，避免在前端重复硬编码）
export interface AgentPolicyContract {
  categories: string[];
  modes: AgentPolicyMode[];
  runtimeModes?: AgentRuntimeMode[];
  tokenBounds: { min: number; max: number };
  defaultTaskMaxInputTokens: number;
  degradeBounds: {
    eventLoopDelaySustainedMs: { min: number; max: number };
    sustainedSamples: { min: number; max: number };
  };
  defaultDegrade: { eventLoopDelaySustainedMs: number; sustainedSamples: number };
}

export interface AgentAuditEntry {
  id: number;
  ts: number;
  kind: string;
  tool?: string;
  risk?: string;
  dataLevel?: string;
  egressLevel?: string;
  categories?: string[];
  origin?: string;
  decision?: string;
  reason?: string;
  outcome?: string;
  grantScope?: string;
  durationMs?: number;
  tokens?: { input?: number; output?: number; estimated?: boolean };
  error?: string;
  summary?: string;
}

export interface AgentAuditPage {
  total: number;
  items: AgentAuditEntry[];
}

export interface AgentAuditStats {
  entries: number;
  evicted: number;
  maxEntries?: number;
  bytes?: number;
  storageWarning?: string;
  persisted?: boolean;
}

export interface AgentAuditExport {
  format: string;
  data: string;
  error?: string;
}

export interface AgentAuditClear {
  cleared?: boolean;
  stats?: AgentAuditStats;
  error?: string;
}

export interface AgentDelta {
  messageId: string;
  delta: string;
}

export interface AgentState {
  running: boolean;
  streaming: boolean;
  error: string;
  storageWarning: string;
  policyWarning?: string;
  policy?: AgentPolicyState;
  degrade?: AgentDegradeState;
  trace?: AgentTraceState;
  confirm: AgentConfirmRequest | null;
  selection: { providerId: string; model: string } | null;
  models: AgentModelOption[];
  maxSteps: number;
  contextWindow: number;
  page: AgentPageInfo | null;
  conversations: AgentConversation[];
  currentId: string | null;
  skills: AgentSkill[];
  messages: AgentMessage[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    calls: number;
    cachedTokens?: number;
    cachedInputTokens?: number;
    cacheHitRate?: number;
  };
  budget?: AgentBudgetState;
  context: AgentContextUsage;
}

export interface AgentManageResult {
  state?: AgentState;
  error?: string;
  policy?: Record<string, unknown>;
  settings?: AgentPolicySettings;
  contract?: AgentPolicyContract;
  removed?: number | boolean;
  audit?: AgentAuditPage | AgentAuditExport | AgentAuditClear | AgentAuditStats;
  stats?: AgentAuditStats;
  runtimeMode?: AgentRuntimeMode;
  trace?: AgentTraceState;
  degrade?: AgentDegradeState;
}

export interface BrowserState {
  language: string;
  languagePreference: string;
  systemLanguage: string;
  languageMessage: string;
  agent: { open: boolean; width: number; position: 'left' | 'right' };
  bookmarkLinkCheck: {
    checking: boolean;
    completed: number;
    total: number;
    results: { url: string; status: 'valid' | 'invalid' | 'unknown'; reason: string; code?: number }[];
  };
  pageControls: {
    zoomFactor: number;
    canZoomIn: boolean;
    canZoomOut: boolean;
    canResetZoom: boolean;
    fullScreen: boolean;
    devToolsOpen: boolean;
  };
  theme: ThemeState;
  font: FontState;
  ui: UiAppearanceState;
  shortcuts: ShortcutState;
  performance: PerformanceState;
  security: SecurityState;
  defaultBrowser: DefaultBrowserState;
  about: AboutState;
  adblock: AdblockSettingsState;
  tabs: TabState[];
  active: number;
  panel: string | null;
  bookmarks: BookmarkItem[];
  bookmarkMessage: string;
  bookmarkRevision: number;
  bookmarkIconSyncing: boolean;
  offer: PasswordOfferState | null;
  favicons: { url: string; favicon: string }[];
  topSites: TopSite[];
  bookmarkBarVisible: boolean;
  bookmarkBarMode: BookmarkBarMode;
  toolsOpen: boolean;
  historyRevision: number;
  historyMessage: string;
  passwords: PasswordSummary[];
  passwordStatus: string;
  passwordMessage: string;
  passwordReady: boolean;
  translationStatus: string;
}

export interface DownloadRow {
  id: string;
  name: string;
  url?: string;
  startedAt: number;
  state: 'active' | 'paused' | 'completed' | 'cancelled' | 'interrupted' | string;
  engine: string;
  connections?: number;
  received?: number;
  total?: number;
  speed?: number;
  path?: string;
  missing?: boolean;
  error?: string;
}

export interface DownloadProgressPatch {
  id: string;
  received?: number;
  total?: number;
  speed?: number;
  connections?: number;
}

export interface BookmarkCommand {
  action: string;
  key?: string;
  parentId?: string;
}

export interface HistoryRow {
  id: number;
  url: string;
  title: string;
  visitedAt: number;
}

export interface HistoryPage {
  rows?: HistoryRow[];
  hasMore?: boolean;
  error?: string;
}

export type AIProtocol = 'openai' | 'anthropic' | 'gemini' | 'ollama';

export interface AIProvider {
  id: string;
  name: string;
  preset: string;
  protocol: AIProtocol;
  endpoint: string;
  key: string;
  models: string[];
  enabled: boolean;
}

export interface AIProviderSummary {
  id: string;
  name: string;
  protocol: AIProtocol;
  enabled: boolean;
  models: string[];
}

export interface AIModelSelection {
  providerId: string;
  model: string;
}

export interface AISettings {
  providers: AIProvider[];
  translation: AIModelSelection | null;
  speech?: AIModelSelection | null;
  presetOrder?: string[];
}

export interface SpeechStatus {
  configured: boolean;
  error?: string;
  providerName?: string;
  model?: string;
}

export interface SpeechTranscribeResult {
  text?: string;
  error?: string;
}

export interface TranslationSettings {
  language: string;
  palette: number;
  model?: AIModelSelection | null;
}

export interface TranslationResult {
  settings?: TranslationSettings | null;
  providers?: AIProviderSummary[];
  error?: string;
}

export interface PasswordResult {
  password?: string;
  error?: string;
}

export interface ActionError {
  error?: string;
}

export interface AddressSuggestion {
  type: 'input' | 'history' | 'bookmark' | 'page' | 'search' | 'tab' | 'command';
  title: string;
  url: string;
  subtitle?: string;
  tabId?: number;
  commandId?: string;
}

export interface EnginePayload {
  id: string;
  name: string;
  kind: 'search' | 'ai';
  template: string;
}

export interface AddressSuggestionState {
  query: string;
  rows: AddressSuggestion[];
  selected: number;
  mode?: '' | 'tabs' | 'commands';
  dark: boolean;
  language?: string;
  ui?: UiAppearance;
}

export interface BookmarkPopupRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BookmarkPopupItem {
  key: string;
  title: string;
  url?: string;
  favicon?: string;
  children?: BookmarkPopupItem[];
}

export interface BookmarkPopupFolder {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BookmarkPopupBarItem {
  key: string;
  left: number;
  right: number;
}

export interface BookmarkPopupPayload {
  items: BookmarkPopupItem[];
  x: number;
  y: number;
  folders?: BookmarkPopupFolder[];
  bar?: BookmarkPopupRect | null;
  barItems?: BookmarkPopupBarItem[];
  dragKey?: string;
  folderId?: string;
}

export interface PrintPrinter {
  name: string;
  displayName: string;
  description: string;
  isDefault: boolean;
}

export interface PrintSettings {
  deviceName: string;
  copies: number;
  color: boolean;
  duplexMode: 'simplex' | 'longEdge' | 'shortEdge';
  landscape: boolean;
  printBackground: boolean;
}

export interface PrintManageResult {
  printers?: PrintPrinter[];
  ok?: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface ToolsMenuState {
  zoomFactor: number;
  canZoomIn: boolean;
  canZoomOut: boolean;
  canResetZoom: boolean;
  fullScreen: boolean;
  devToolsOpen: boolean;
  canFind: boolean;
  canPrint: boolean;
  dark: boolean;
  themeMode: ThemeMode;
  language?: string;
  ui?: UiAppearance;
  shortcuts?: Record<string, string>;
}

export interface TabMenuState {
  tabBarPosition: TabBarPosition;
  hasTab: boolean;
  canRestore: boolean;
  canReload: boolean;
  muted: boolean;
  sleeping: boolean;
  canMute: boolean;
  canSleep: boolean;
  canCloseOthers: boolean;
  canCloseLeft: boolean;
  canCloseRight: boolean;
  dark: boolean;
  language?: string;
  ui?: UiAppearance;
  shortcuts?: Record<string, string>;
}

export interface BookmarkMenuState {
  bookmarkBarMode: BookmarkBarMode;
  hasItem: boolean;
  hasUrl: boolean;
  canAddCurrent: boolean;
  dark: boolean;
  language?: string;
  ui?: UiAppearance;
  shortcuts?: Record<string, string>;
}

export interface BookmarkQuickState {
  session: number;
  key: string;
  title: string;
  url: string;
  parentId: string;
  folders: { id: string; title: string; path: string }[];
  existingUrls?: string[];
  dark: boolean;
  language?: string;
  ui?: UiAppearance;
}

export interface AdblockRuleState {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

export interface AdblockSettingsState {
  enabled: boolean;
  updating: boolean;
  updatedAt: number;
  message: string;
  rules: AdblockRuleState[];
  customUrls: string[];
}

export interface AdblockPopupState {
  host: string;
  url: string;
  count: number;
  domainCount: number;
  items: { url: string; host: string; path: string; count: number }[];
  rulesLabel: string;
  dark: boolean;
  language?: string;
  ui?: UiAppearance;
}

export interface SiteControlsState {
  origin: string;
  host: string;
  secure: boolean;
  zoomFactor: number;
  canZoomIn: boolean;
  canZoomOut: boolean;
  canResetZoom: boolean;
  dark: boolean;
  language?: string;
  ui?: UiAppearance;
}

export interface FindPopupState {
  query: string;
  activeMatchOrdinal: number;
  matches: number;
  dark: boolean;
  language?: string;
  ui?: UiAppearance;
}

export interface DownloadEngineState {
  id: string;
  label: string;
  enabled: boolean;
  command: string;
  resolved: string;
  custom: string;
  fromEnv: boolean;
  envVar: string;
  available: boolean;
  version: string;
  error: string;
  checked: boolean;
  supportsCredentials: boolean;
  installable: boolean;
}

export interface DownloadEnginesState {
  order: string[];
  engines: Record<string, DownloadEngineState>;
  native: { id: 'native'; label: 'Chromium' };
  message: string;
}

export interface DownloadEnginesResult {
  state?: DownloadEnginesState;
  error?: string;
}

export interface DownloadSettingsState {
  directory: string;
  ask: boolean;
  systemDirectory: string;
  effectiveDirectory: string;
  message: string;
}

export interface DownloadSettingsResult {
  settings?: DownloadSettingsState;
  canceled?: boolean;
  error?: string;
}

export type BrowserStateUpdate = Partial<Omit<BrowserState, 'tabs'>> & {
  tabs?: TabState[];
  tabUpdates?: TabState[];
};

export interface BrowserBridge {
  platform: string;
  manageAI(action: string, value?: unknown): Promise<{ settings?: AISettings | null; result?: string; error?: string }>;
  speechStatus?(): Promise<SpeechStatus>;
  transcribeSpeech?(payload: { audio: Uint8Array; mime: string }): Promise<SpeechTranscribeResult>;
  manageAgent(action: string, value?: unknown): Promise<AgentManageResult>;
  onAgentState(callback: (state: AgentState) => void): () => void;
  onAgentDelta(callback: (delta: AgentDelta) => void): () => void;
  // A7 入口事件：主进程推送 'agent:entry'；当前分支 preload 可能尚未暴露，故声明为可选。
  onAgentEntry?(callback: (payload: AgentEntryPayload) => void): () => void;
  manageAbout(action: string, value?: unknown): Promise<{ state?: AboutState; error?: string }>;
  manageDownloadEngines(action: string, value?: unknown): Promise<DownloadEnginesResult>;
  manageDownloadSettings(action: string, value?: unknown): Promise<DownloadSettingsResult>;
  listFonts(): Promise<{ fonts: string[] }>;
  managePrint(action: string, value?: unknown): Promise<PrintManageResult>;
  act(action: string, value?: unknown): void;
  onState(callback: (state: BrowserStateUpdate) => void): void;
  onSettingsSection(callback: (section: string) => void): void;
  initialState(): Promise<BrowserStateUpdate | null>;
  onDownloads(callback: (rows: DownloadRow[]) => void): void;
  onDownloadProgress(callback: (rows: DownloadProgressPatch[]) => void): void;
  onFocus(callback: () => void): void;
  onBookmarkCommand(callback: (command: BookmarkCommand) => void): void;
  onResize(callback: (width: number) => void): void;
  managePassword(action: string, value?: unknown): Promise<PasswordResult>;
  clearBrowsingData(selection: string[], minutes: number): Promise<ActionError>;
  manageHistory(action: string, value?: unknown): Promise<HistoryPage & ActionError>;
  suggestAddress(value: { engine: string | EnginePayload; query: string; bounds: { x: number; y: number; width: number } }): Promise<{ rows: AddressSuggestion[] }>;
  addressCommand(action: string, value?: unknown): void;
  onAddressClosed(callback: (reason: string) => void): void;
  manageTranslation(action: string, value?: unknown): Promise<TranslationResult & ActionError>;
}

declare global {
  interface Window {
    browser: BrowserBridge;
    addressSuggestions: {
      onState(callback: (state: AddressSuggestionState) => void): void;
      act(action: string, value?: number): void;
    };
    toolsMenu: {
      onState(callback: (state: ToolsMenuState) => void): void;
      act(action: string, value?: unknown): void;
    };
    tabMenu: {
      onState(callback: (state: TabMenuState) => void): void;
      act(action: string, value?: unknown): void;
    };
    bookmarkMenu: {
      onState(callback: (state: BookmarkMenuState) => void): void;
      act(action: string, value?: unknown): void;
    };
    bookmarkQuick: {
      onState(callback: (state: BookmarkQuickState) => void): void;
      act(action: string, value?: unknown): void;
    };
    siteControls: {
      onState(callback: (state: SiteControlsState) => void): void;
      act(action: string, value?: unknown): void;
    };
    adblockPopup: {
      onState(callback: (state: AdblockPopupState) => void): void;
      act(action: string, value?: unknown): void;
    };
    findPopup: {
      onState(callback: (state: FindPopupState) => void): void;
      onFocus(callback: () => void): void;
      act(action: string, value?: unknown): void;
    };
    bookmarkPopup: {
      onItems(callback: (payload: BookmarkPopupPayload) => void): void;
      onRename(callback: (key: string) => void): void;
      onRenamed(callback: (value: { key: string; title: string }) => void): void;
      onRemoved(callback: (key: string) => void): void;
      act(action: string, value?: unknown): void;
    };
  }
}

export const bridge: BrowserBridge = window.browser;

// 包装主进程 'agent:entry' 订阅：window.browser.onAgentEntry 尚未暴露（或异常）时返回空取消函数兜底，
// 调用方无需关心 preload 是否已提供该能力。
export function onAgentEntry(callback: (payload: AgentEntryPayload) => void): () => void {
  const api = window.browser;
  if (!api || typeof api.onAgentEntry !== 'function') return () => {};
  try {
    const unsubscribe = api.onAgentEntry(callback);
    return typeof unsubscribe === 'function' ? unsubscribe : () => {};
  } catch {
    return () => {};
  }
}
