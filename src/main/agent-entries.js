// A7 一等公民入口的纯逻辑层：入口描述符、选区文本规范化、地址栏 AI 命令解析。
// 本模块不依赖 electron，也不注册监听，供右键菜单、划词浮条与地址栏复用。

const AGENT_ENTRY_IDS = Object.freeze([
  'ask-agent',
  'summarize-selection',
  'explain-selection',
  'translate-selection',
]);

const MAX_SELECTION_CHARS = 2000;

// 入口元数据：顺序即菜单顺序，labelKey 对应共享 i18n 的 agent.entry.* 文案。
const ENTRY_DEFINITIONS = Object.freeze([
  Object.freeze({ id: 'ask-agent', labelKey: 'agent.entry.ask', icon: 'sparkles', action: 'ask', needsSelection: false }),
  Object.freeze({ id: 'summarize-selection', labelKey: 'agent.entry.summarize', icon: 'list', action: 'summarize', needsSelection: true }),
  Object.freeze({ id: 'explain-selection', labelKey: 'agent.entry.explain', icon: 'book-open', action: 'explain', needsSelection: true }),
  Object.freeze({ id: 'translate-selection', labelKey: 'agent.entry.translate', icon: 'languages', action: 'translate', needsSelection: true }),
]);

// 选区文本规范化：折叠连续空白、去首尾空白，再按字符（码点）截断后去掉截断处的尾部空白。
function normalizeSelectionText(text, maxChars = MAX_SELECTION_CHARS) {
  if (typeof text !== 'string') return '';
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_SELECTION_CHARS;
  const chars = Array.from(collapsed);
  if (chars.length <= limit) return collapsed;
  return chars.slice(0, limit).join('').replace(/\s+$/, '');
}

// 生成入口菜单描述符：enabled 只表达“当前是否可用”，入口是否真正展示由调用方决定。
function buildSelectionEntryItems({ selectionText, hasPage, aiConfigured, translateAvailable } = {}) {
  const selection = normalizeSelectionText(selectionText);
  const hasSelection = selection.length > 0;
  const ai = Boolean(aiConfigured);
  const page = Boolean(hasPage);
  const translate = Boolean(translateAvailable);
  return ENTRY_DEFINITIONS.map(entry => {
    let enabled;
    if (entry.id === 'ask-agent') enabled = ai;
    else if (entry.id === 'translate-selection') enabled = translate && hasSelection;
    else enabled = ai && page && hasSelection;
    return { id: entry.id, labelKey: entry.labelKey, icon: entry.icon, enabled, selection };
  });
}

// 入口 id → 动作描述；未知 id 返回 null，由调用方忽略。
function resolveEntryAction(id) {
  if (typeof id !== 'string') return null;
  const entry = ENTRY_DEFINITIONS.find(item => item.id === id);
  return entry ? { action: entry.action, needsSelection: entry.needsSelection } : null;
}

// 地址栏 AI 命令：支持 `?<查询>` 与 `ai <查询>` 两种前缀。
// 只有 `?` 紧跟任意内容（含 URL）或 `ai` 位于开头且其后为空白/结束时才算命令。
function parseAddressAiCommand(input) {
  if (typeof input !== 'string') return { matched: false, query: '' };
  const text = input.trim();
  if (!text) return { matched: false, query: '' };
  if (text.startsWith('?')) return { matched: true, query: text.slice(1).trim() };
  const keyword = /^ai(?:\s+|$)/i.exec(text);
  if (keyword) return { matched: true, query: text.slice(keyword[0].length).trim() };
  return { matched: false, query: '' };
}

module.exports = {
  AGENT_ENTRY_IDS,
  MAX_SELECTION_CHARS,
  normalizeSelectionText,
  buildSelectionEntryItems,
  resolveEntryAction,
  parseAddressAiCommand,
};
