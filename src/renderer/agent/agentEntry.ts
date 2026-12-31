// A7 一等入口与侧栏上下文 chips 的纯逻辑：不依赖 Vue / DOM，便于阅读与单测。
// 约定：
// - 选区文本规范化后最多保留 2000 字符；提示词总长裁剪到 8000 字符（与主进程 send 截断一致）。
// - 入口模板（summarize/explain/translate）与选区/页面上下文块都走共享 i18n，便于中英文一致。

export type AgentEntryAction = 'ask' | 'summarize' | 'explain' | 'translate';

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export const MAX_SELECTION_CHARS = 2000;
export const MAX_PROMPT_CHARS = 8000;
export const SELECTION_PREVIEW_CHARS = 40;

const ENTRY_ACTIONS: readonly AgentEntryAction[] = ['ask', 'summarize', 'explain', 'translate'];

export function isEntryAction(value: unknown): value is AgentEntryAction {
  return typeof value === 'string' && (ENTRY_ACTIONS as readonly string[]).includes(value);
}

function clampCodePoints(text: string, maxChars: number): string {
  if (!maxChars || maxChars <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, maxChars).join('');
}

// 选区规范化：折叠连续空白、去首尾空白，再按字符（码点）截断到上限。
export function normalizeSelection(value: unknown, maxChars: number = MAX_SELECTION_CHARS): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_SELECTION_CHARS;
  return clampCodePoints(collapsed, limit).replace(/\s+$/, '');
}

// 选区 chip 预览：约 40 字符截断并加省略号，完整文本仍保留在 chip 状态中。
export function selectionPreview(text: string, maxChars: number = SELECTION_PREVIEW_CHARS): string {
  const source = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!source) return '';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : SELECTION_PREVIEW_CHARS;
  const chars = Array.from(source);
  if (chars.length <= limit) return source;
  return chars.slice(0, limit).join('').replace(/\s+$/, '') + '…';
}

// 与主进程 send 的 8000 字符上限一致（按 UTF-16 长度裁剪）。
export function clampPrompt(text: string, maxChars: number = MAX_PROMPT_CHARS): string {
  const source = typeof text === 'string' ? text : '';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_PROMPT_CHARS;
  return source.length > limit ? source.slice(0, limit) : source;
}

export function composeSelectionBlock(selection: string, t: Translate): string {
  const text = normalizeSelection(selection);
  if (!text) return '';
  return t('agent.entry.selectionBlock', { text });
}

export interface PageContextLike {
  title?: string | null;
  url?: string | null;
}

export function composePageBlock(page: PageContextLike | null | undefined, t: Translate): string {
  const url = typeof page?.url === 'string' ? page.url.trim() : '';
  if (!url) return '';
  const title = typeof page?.title === 'string' && page.title.trim() ? page.title.trim() : url;
  return t('agent.entry.pageBlock', { title, url });
}

// 自动发送的入口提示词：入口说明模板 + 选区文本块；ask 不自动发送，返回空串由调用方处理。
export function composeEntryPrompt(action: AgentEntryAction | string, selection: string, t: Translate): string {
  const text = normalizeSelection(selection);
  if (!text) return '';
  const name: Exclude<AgentEntryAction, 'ask'> = isEntryAction(action) && action !== 'ask' ? action : 'summarize';
  const key = 'agent.entry.prompt.' + name;
  const template = t(key);
  const block = composeSelectionBlock(text, t);
  const instruction = template && template !== key ? template : '';
  return clampPrompt(instruction ? `${instruction}\n\n${block}` : block);
}

export interface OutgoingContext {
  text: string;
  selection?: string | null;
  selectionPinned?: boolean;
  page?: PageContextLike | null;
  pagePinned?: boolean;
}

// 普通发送：已固定的当前页 chip 与选区 chip 按 页面块 → 选区块 → 用户输入 的顺序前置，未固定不附加。
export function composeOutgoingText(ctx: OutgoingContext, t: Translate): string {
  const input = typeof ctx.text === 'string' ? ctx.text.trim() : '';
  const blocks: string[] = [];
  if (ctx.pagePinned && ctx.page) {
    const block = composePageBlock(ctx.page, t);
    if (block) blocks.push(block);
  }
  if (ctx.selectionPinned && ctx.selection) {
    const block = composeSelectionBlock(ctx.selection, t);
    if (block) blocks.push(block);
  }
  if (input) blocks.push(input);
  return clampPrompt(blocks.join('\n\n'));
}
