'use strict';

// 燕灵 Agent 出站闸门（S11）：在请求发往模型前对最终 payload（system + messages + tools）做请求级扫描与分流。
// 纯逻辑 + 可注入回调：无 Electron 依赖、不做 IO/网络/存储，可在纯 Node 单测运行。
//
// 口径（与 docs/agent-adr.md、src/shared/agent-policy.js 一致）：
// - L3 机密（password/cookie/authorization/token/apikey/privateKey/idNumber/bankCard）恒脱敏为占位符
//   `<已脱敏:类别#序号>`，原文永不出站；PII（email/phone/address）在安全版本中同样脱敏；
// - L2 敏感类别只由“消息来源（role + 工具名）+ 结构化字段”分类，不读取页面文本内容作为策略输入
//   （硬规则 policy-no-page-text）；
// - 权限判定全部委托 resolveEgressDecision（模式/无痕/运行模式/站点规则/会话授权/类别开关），本模块不自行发明策略。
//
// 三个 payload 变体（scanPayload / planEgress 同时产出）：
// - redactedPayload：L3 + PII 全部脱敏（默认发送的安全版本）；
// - rawWithSecretsRedacted：仅 L3 脱敏、L2（含表单值/PII）保留（仅当策略 allowRaw=true 且用户显式选择“原样发送”时使用）；
// - 原 payload 永不被本模块返回用于发送。

const {
  L2_CATEGORIES,
  L3_KINDS,
  CONFIRM_SCOPES,
  DECISIONS,
  POLICY_REASONS,
  REDACT_PLACEHOLDER,
} = require('../shared/agent-policy');
const { getToolMeta } = require('../shared/agent-tool-meta');
const {
  redactData,
  redactTextWithPlaceholders,
  redactPageUrl,
  createRedactionContext,
  kindForFieldKey,
} = require('./redact');
const {
  resolveEgressDecision,
  normalizeOrigin,
  egressGrantKey,
} = require('./agent-policy');
const { matchSiteRule } = require('./agent-policy-store');

const L3_KIND_SET = new Set(L3_KINDS);
const PII_KINDS = Object.freeze(['email', 'phone', 'address']);
const PLACEHOLDER_KIND_ORDER = Object.freeze([...L3_KINDS, ...PII_KINDS]);
const L2_CATEGORY_SET = new Set(L2_CATEGORIES);
const PLACEHOLDER_FULL = /^<已脱敏:[\w-]+#\d+>$/;
const PLACEHOLDER_GLOBAL = /<已脱敏:([\w-]+)#(\d+)>/g;
const PLACEHOLDER_PREFIX = REDACT_PLACEHOLDER.PREFIX;
const URL_KEYS = /^(?:url|href|pageurl|page_url|location|link|action|endpoint)$/i;
const MAX_JSON_DEPTH = 24;

/**
 * 工具结果 → L2 敏感类别映射（按工具名，与 TOOL_META.dataLevel 对齐）。
 * - get_browser_state：标签页列表/浏览器状态 → otherTabs；
 * - list_bookmarks / search_history / list_skills / save_skill / delete_skill：书签、历史、技能 → bookmarksHistorySkills；
 * - get_network_requests / get_response_body：网络请求与响应体 → network；
 * - fill_saved_login：已保存账号用户名（密码明文不进入结果） → savedUsernames；
 * - run_page_script：可读取 localStorage/sessionStorage/DOM → storage（结果中若混有表单值不再额外计 formValues，保守归 storage）；
 * - set_security：工具元数据 dataLevel=L2（安全概览），保守归 storage（无更贴切类别，受 storage 开关与确认约束）。
 * 未列出但 TOOL_META.dataLevel === 'L2' 的新工具保守回退到 storage。
 */
const TOOL_L2_CATEGORY = Object.freeze({
  get_browser_state: 'otherTabs',
  list_bookmarks: 'bookmarksHistorySkills',
  search_history: 'bookmarksHistorySkills',
  list_skills: 'bookmarksHistorySkills',
  save_skill: 'bookmarksHistorySkills',
  delete_skill: 'bookmarksHistorySkills',
  get_network_requests: 'network',
  get_response_body: 'network',
  fill_saved_login: 'savedUsernames',
  run_page_script: 'storage',
  set_security: 'storage',
  // 注意：capture_screenshot 不在此表内——它的工具结果文本只含尺寸/标题/网址等元信息，
  // 真正的敏感载荷是随后的图像内容块（由 classifyL2 的 image 块分支计 screenshot，见 TOOL_RESULT_METADATA_ONLY）。
});
const TOOL_L2_FALLBACK = 'storage';
// dataLevel=L2 但结果文本本身只是元信息的工具：不按 L2 计（避免同一张截图在下一次请求被重复确认）；
// 其敏感图像内容由消息里的 image 内容块单独计 screenshot。
const TOOL_RESULT_METADATA_ONLY = new Set(['capture_screenshot']);
// dataLevel=L1 的页面工具：默认 L1，仅当结果中出现“带非空 value 的表单字段”时计 formValues。
const PAGE_L1_TOOLS = Object.freeze(['read_page', 'click_element', 'type_text']);
const PAGE_L1_TOOL_SET = new Set(PAGE_L1_TOOLS);

const CATEGORY_LABELS = Object.freeze({
  formValues: '表单值',
  network: '网络请求',
  bookmarksHistorySkills: '书签/历史/技能',
  otherTabs: '其他标签页',
  screenshot: '截图',
  savedUsernames: '已保存账号',
  clipboard: '剪贴板',
  console: '控制台',
  storage: '页面存储',
  downloads: '下载记录',
});
const SECRET_LABELS = Object.freeze({
  password: '密码',
  cookie: 'Cookie',
  authorization: 'Authorization',
  token: 'Token',
  apikey: 'API Key',
  privateKey: '私钥',
  idNumber: '证件号',
  bankCard: '银行卡',
  otherSiteData: '其他站点数据',
  email: '邮箱',
  phone: '手机号',
  address: '地址',
});
const REASON_LABELS = Object.freeze({
  'hard-rule': '硬规则',
  incognito: '无痕模式',
  'strict-mode': '严格模式',
  'runtime-mode': '运行模式',
  'site-rule': '站点规则',
  'session-grant': '会话授权',
  'tool-default': '默认策略',
  'unknown-tool': '未知工具',
});

const EGRESS_DENY_MESSAGE = '敏感数据外发已被策略拒绝';
const EGRESS_READONLY_DENY_MESSAGE = '只读模式下禁止向模型发送敏感数据';
const EGRESS_CONFIRM_DENIED_MESSAGE = '已取消发送敏感数据';
const EGRESS_CONFIRM_TIMEOUT_MESSAGE = '外发确认超时，已取消发送敏感数据';
const EGRESS_CONFIRM_UNAVAILABLE_MESSAGE = '外发确认不可用，已拒绝发送敏感数据';
const EGRESS_CONFIRM_FAILED_MESSAGE = '外发确认失败，已取消发送敏感数据';
const EGRESS_SCAN_FAILED_MESSAGE = '外发检测失败，已取消发送敏感数据';

function isPlaceholderLike(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return PLACEHOLDER_FULL.test(trimmed) || trimmed.startsWith(PLACEHOLDER_PREFIX);
}

// ---------------------------------------------------------------------------
// 一、脱敏：安全版本（L3 + PII）与“原样发送”版本（仅 L3）
// ---------------------------------------------------------------------------

/**
 * 从全量脱敏结果中还原 PII 占位符（email/phone/address）为原文，L3 占位符保持不变。
 * 仅用于 rawWithSecretsRedacted：脱敏只做“原位置换”，据此用字面量锚点把 PII 片段对齐回原文。
 * 任何无法无歧义对齐的情况一律回退为全量脱敏结果（宁可多脱敏，绝不放过 L3）。
 */
function restorePiiPlaceholders(original, redacted) {
  const segments = [];
  let last = 0;
  let hasPii = false;
  let match;
  PLACEHOLDER_GLOBAL.lastIndex = 0;
  while ((match = PLACEHOLDER_GLOBAL.exec(redacted))) {
    segments.push({ literal: redacted.slice(last, match.index) });
    const kind = match[1];
    if (!L3_KIND_SET.has(kind)) hasPii = true;
    segments.push({ kind, placeholder: match[0] });
    last = match.index + match[0].length;
  }
  if (!hasPii) return redacted;
  const tail = redacted.slice(last);
  let pos = 0;
  let out = '';
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segment.literal !== undefined) {
      if (!original.startsWith(segment.literal, pos)) return redacted;
      out += segment.literal;
      pos += segment.literal.length;
      continue;
    }
    const nextLiteral = index + 1 < segments.length ? segments[index + 1].literal : tail;
    let raw;
    if (!nextLiteral) {
      // 后面没有可锚定的字面量：仅当这是最后一个占位符时可确定范围，否则回退全量脱敏。
      if (index + 2 < segments.length) return redacted;
      raw = original.slice(pos);
      pos = original.length;
    } else {
      const found = original.indexOf(nextLiteral, pos);
      if (found < 0) return redacted;
      raw = original.slice(pos, found);
      pos = found;
    }
    out += L3_KIND_SET.has(segment.kind) ? segment.placeholder : raw;
  }
  if (!original.startsWith(tail, pos)) return redacted;
  return out + tail;
}

/** 纯文本 L3-only 脱敏：先走 redact.js 全量占位符脱敏，再还原 PII 片段。 */
function redactTextL3Only(text, ctx) {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  const full = redactTextWithPlaceholders(text, ctx);
  if (full === text) return text;
  return restorePiiPlaceholders(text, full);
}

/** 元素对象 → L3 类别（仅 password 属 L3；email/phone/address 属 L2 表单值，原样发送版本保留）。 */
function l3KindForElement(value) {
  if (!value || typeof value !== 'object') return '';
  const type = String(value.type ?? '').trim().toLowerCase();
  const autocomplete = String(value.autocomplete ?? '').trim().toLowerCase();
  if (type === 'password' || autocomplete === 'current-password' || autocomplete === 'new-password') return 'password';
  const byName = kindForFieldKey(value.name) || kindForFieldKey(value.id);
  return L3_KIND_SET.has(byName) ? byName : '';
}

/** 结构化 JSON 的 L3-only 脱敏（仅替换 L3 字段/元素值；不修改入参）。 */
function redactJsonL3Only(value, ctx, depth) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') return redactTextL3Only(value, ctx);
  if (type !== 'object') return value;
  if (depth >= MAX_JSON_DEPTH) return value;
  if (Array.isArray(value)) return value.map(item => redactJsonL3Only(item, ctx, depth + 1));
  if (value instanceof Date) return value;
  const valueKind = l3KindForElement(value);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'value' && valueKind) {
      if (item === null || item === undefined || isPlaceholderLike(item)) out[key] = item;
      else out[key] = ctx.placeholder(valueKind);
      continue;
    }
    const kind = kindForFieldKey(key);
    if (kind && L3_KIND_SET.has(kind)) {
      if (item === null || item === undefined || isPlaceholderLike(item)) out[key] = item;
      else out[key] = ctx.placeholder(kind);
      continue;
    }
    if (typeof item === 'string' && item.length <= 8192 && URL_KEYS.test(key)) {
      out[key] = redactPageUrl(item, { context: ctx });
      continue;
    }
    out[key] = redactJsonL3Only(item, ctx, depth + 1);
  }
  return out;
}

function tryParseJsonObject(text) {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 字符串全量脱敏：可解析为 JSON 时按对象语义脱敏（覆盖元素 value 等无敏感键名的机密），否则纯文本脱敏。 */
function redactStringFull(text, ctx) {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  const parsed = tryParseJsonObject(text);
  if (parsed) {
    const before = JSON.stringify(parsed);
    const redacted = redactData(parsed, { context: ctx });
    const after = JSON.stringify(redacted);
    // 无敏感内容时保留原始字符串（含原始排版），避免无谓改写。
    return after === before ? text : after;
  }
  return redactTextWithPlaceholders(text, ctx);
}

/** 字符串 L3-only 脱敏（“原样发送”版本：L2 表单值/PII 保留，L3 仍脱敏）。 */
function redactStringL3Only(text, ctx) {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  const parsed = tryParseJsonObject(text);
  if (parsed) {
    const before = JSON.stringify(parsed);
    const redacted = redactJsonL3Only(parsed, ctx, 0);
    const after = JSON.stringify(redacted);
    return after === before ? text : after;
  }
  return redactTextL3Only(text, ctx);
}

const BINARY_BLOCK_TYPES = new Set(['image', 'image_url']);
// A5：图像/截图属 L2 敏感且无法逐字段脱敏——脱敏版本（默认发送的安全版本）一律不发送图像本体，
// 只保留一段文字占位说明；只有“原样发送”版本（rawWithSecretsRedacted，仍需 allow-raw 显式选择）保留图像。
const EGRESS_IMAGE_OMITTED_TEXT = '[图像已按脱敏策略省略：本次未向模型发送截图/图像内容，仅保留文字元信息（尺寸、页面标题与网址等）。]';

/** 多模态 content 等任意结构：递归脱敏字符串叶子；只有“原样发送”版本保留 image/image_url 块。 */
function redactContentValue(value, ctx, l3Only) {
  if (typeof value === 'string') return l3Only ? redactStringL3Only(value, ctx) : redactStringFull(value, ctx);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactContentValue(item, ctx, l3Only));
  if (BINARY_BLOCK_TYPES.has(value.type)) {
    return l3Only ? { ...value } : { type: 'text', text: EGRESS_IMAGE_OMITTED_TEXT };
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = redactContentValue(item, ctx, l3Only);
  return out;
}

/** 工具 schema 等静态结构：只做纯文本脱敏，不做键名语义脱敏（避免把 schema 里的 password/address 属性定义替换成占位符）。 */
function redactSchemaValue(value, ctx) {
  if (typeof value === 'string') return redactTextWithPlaceholders(value, ctx);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactSchemaValue(item, ctx));
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = redactSchemaValue(item, ctx);
  return out;
}

function redactToolCall(call, ctx, l3Only) {
  if (!call || typeof call !== 'object') return call;
  const out = { ...call };
  if (typeof call.name === 'string') {
    out.name = l3Only ? redactTextL3Only(call.name, ctx) : redactTextWithPlaceholders(call.name, ctx);
  }
  if (Object.prototype.hasOwnProperty.call(call, 'arguments')) {
    const args = call.arguments;
    if (typeof args === 'string') out.arguments = l3Only ? redactStringL3Only(args, ctx) : redactStringFull(args, ctx);
    else if (args && typeof args === 'object') out.arguments = l3Only ? redactJsonL3Only(args, ctx, 0) : redactData(args, { context: ctx });
    else out.arguments = args;
  }
  return out;
}

/**
 * 扫描最终 payload 中的全部字符串，产出脱敏后的两个变体与统计。
 * 不修改入参；消息结构（role / toolCallId / name / toolCalls[].id 等）保持，保证协议配对合法。
 * @param {{system?:string,messages?:Array,tools?:Array}} payload
 * @returns {{secrets:Array<{kind:string,count:number}>,redactedPayload:object,rawWithSecretsRedacted:object,redactionCounts:object,changed:boolean}}
 */
function scanPayload(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const ctxFull = createRedactionContext();
  const ctxRaw = createRedactionContext();
  const systemSource = typeof source.system === 'string' ? source.system : '';
  const messagesSource = Array.isArray(source.messages) ? source.messages : [];
  const toolsSource = Array.isArray(source.tools) ? source.tools : [];

  const system = redactStringFull(systemSource, ctxFull);
  const systemRaw = redactStringL3Only(systemSource, ctxRaw);

  const tools = toolsSource.map(tool => redactSchemaValue(tool, ctxFull));
  // 工具 schema 为静态公开元数据（L0），“原样发送”版本沿用同一份脱敏结果。
  const toolsRaw = tools;

  const messages = [];
  const messagesRaw = [];
  for (const message of messagesSource) {
    if (!message || typeof message !== 'object') {
      messages.push(message);
      messagesRaw.push(message);
      continue;
    }
    const safe = { ...message };
    const raw = { ...message };
    if (Object.prototype.hasOwnProperty.call(message, 'content')) {
      safe.content = typeof message.content === 'string'
        ? redactStringFull(message.content, ctxFull)
        : redactContentValue(message.content, ctxFull, false);
      raw.content = typeof message.content === 'string'
        ? redactStringL3Only(message.content, ctxRaw)
        : redactContentValue(message.content, ctxRaw, true);
    }
    if (typeof message.name === 'string') {
      safe.name = redactTextWithPlaceholders(message.name, ctxFull);
      raw.name = redactTextL3Only(message.name, ctxRaw);
    }
    if (Array.isArray(message.toolCalls)) {
      safe.toolCalls = message.toolCalls.map(call => redactToolCall(call, ctxFull, false));
      raw.toolCalls = message.toolCalls.map(call => redactToolCall(call, ctxRaw, true));
    }
    messages.push(safe);
    messagesRaw.push(raw);
  }

  const redactionCounts = ctxFull.counts();
  const secrets = PLACEHOLDER_KIND_ORDER
    .filter(kind => (redactionCounts[kind] || 0) > 0)
    .map(kind => ({ kind, count: redactionCounts[kind] }));

  return {
    secrets,
    redactedPayload: { system, messages, tools },
    rawWithSecretsRedacted: { system: systemRaw, messages: messagesRaw, tools: toolsRaw },
    redactionCounts,
    changed: secrets.length > 0,
  };
}

// ---------------------------------------------------------------------------
// 二、L2 分类：只依赖来源（role + 工具名）与结构化字段，不读页面文本做策略判断
// ---------------------------------------------------------------------------

const SKILLS_HEADING = '## 技能（Skills）';
const SKILLS_EMPTY_MARKER = '当前没有配置技能';

/**
 * 系统提示中的技能段判定：命中 `## 技能（Skills）` 且不是“当前没有配置技能”即计 bookmarksHistorySkills。
 * 计数口径：匹配技能正文（`### 名称` 标题数）+ 其他已启用技能条目（`- 名称` 条目数）；无法识别条目时按 1 计。
 */
function countSkillSection(system) {
  if (typeof system !== 'string' || !system) return 0;
  const index = system.indexOf(SKILLS_HEADING);
  if (index < 0) return 0;
  const section = system.slice(index);
  if (section.includes(SKILLS_EMPTY_MARKER)) return 0;
  let count = 0;
  const matchedIndex = section.indexOf('当前页面匹配的技能：');
  const othersIndex = section.indexOf('其他已启用技能');
  if (matchedIndex >= 0) {
    const end = othersIndex > matchedIndex ? othersIndex : section.length;
    count += (section.slice(matchedIndex, end).match(/^### /gm) || []).length;
  }
  if (othersIndex >= 0) {
    count += (section.slice(othersIndex).match(/^- /gm) || []).length;
  }
  return count > 0 ? count : 1;
}

/** 单个对象是否像“带非空值的表单字段”（read_page 元素：tag=input/textarea/select 或含 type/name）。 */
function isFormFieldWithValue(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const value = node.value;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || isPlaceholderLike(trimmed)) return false;
  const type = typeof node.type === 'string' ? node.type.trim().toLowerCase() : '';
  if (type === 'password') return false;
  const autocomplete = typeof node.autocomplete === 'string' ? node.autocomplete.trim().toLowerCase() : '';
  if (autocomplete === 'current-password' || autocomplete === 'new-password') return false;
  const tag = typeof node.tag === 'string' ? node.tag.trim().toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select'
    || typeof node.type === 'string' || typeof node.name === 'string';
}

/** 统计工具结果 JSON 中带非空值的表单字段数量（排除占位符与 password 类型）。 */
function countFormValues(content) {
  let parsed = content;
  if (typeof content === 'string') {
    if (!content) return 0;
    try {
      parsed = JSON.parse(content);
    } catch {
      return 0;
    }
  }
  if (!parsed || typeof parsed !== 'object') return 0;
  let count = 0;
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (isFormFieldWithValue(node)) count += 1;
    for (const item of Object.values(node)) {
      if (item && typeof item === 'object') visit(item, depth + 1);
    }
  };
  visit(parsed, 0);
  return count;
}

/**
 * 对最终 payload 做 L2 敏感类别分类。
 * - 工具消息（role === 'tool'）：按工具名映射（见 TOOL_L2_CATEGORY）；read_page/click_element/type_text 默认 L1，
 *   仅当结果 JSON 中存在带非空 value 的表单字段（排除占位符与 password）时计 formValues；
 * - 系统提示：注入已启用技能（匹配正文或其他已启用技能条目）→ bookmarksHistorySkills；
 * - 消息 content 为数组且含 type:'image'（或 image_url'）→ screenshot。
 * @param {{system?:string,messages?:Array,tools?:Array}} payload
 * @returns {{categories:string[],details:Object<string,number>}}
 */
function classifyL2(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  const counts = Object.create(null);
  const bump = (category, count = 1) => {
    if (!L2_CATEGORY_SET.has(category) || !(count > 0)) return;
    counts[category] = (counts[category] || 0) + count;
  };
  const messages = Array.isArray(source.messages) ? source.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block && typeof block === 'object' && BINARY_BLOCK_TYPES.has(block.type)) bump('screenshot');
      }
    }
    if (message.role !== 'tool') continue;
    const name = typeof message.name === 'string' ? message.name.trim() : '';
    if (Object.prototype.hasOwnProperty.call(TOOL_L2_CATEGORY, name)) {
      bump(TOOL_L2_CATEGORY[name]);
      continue;
    }
    if (PAGE_L1_TOOL_SET.has(name)) {
      const formCount = countFormValues(message.content);
      if (formCount > 0) bump('formValues', formCount);
      continue;
    }
    // 结果文本仅为元信息的 L2 工具（截图）：仅图像内容块计 screenshot，工具消息本身不再重复计 L2。
    if (TOOL_RESULT_METADATA_ONLY.has(name)) continue;
    const meta = getToolMeta(name);
    if (meta && meta.dataLevel === 'L2') bump(TOOL_L2_FALLBACK);
  }
  const system = typeof source.system === 'string' ? source.system : '';
  const skillCount = countSkillSection(system);
  if (skillCount > 0) bump('bookmarksHistorySkills', skillCount);

  const categories = L2_CATEGORIES.filter(category => (counts[category] || 0) > 0);
  const details = {};
  for (const category of categories) details[category] = counts[category];
  return { categories, details };
}

// ---------------------------------------------------------------------------
// 三、外发方案：扫描 + 分类 + 策略判定
// ---------------------------------------------------------------------------

function describeCategories(categories, details) {
  return categories.map(category => `${CATEGORY_LABELS[category] || category} ${details[category] || 0} 项`).join('、');
}

function describeSecrets(secrets) {
  return secrets.map(item => `${SECRET_LABELS[item.kind] || item.kind} ${item.count} 处`).join('、');
}

/** payload 字符规模（system + 消息正文 + 工具调用参数），用于脱敏预览。 */
function countPayloadChars(payload) {
  const source = payload && typeof payload === 'object' ? payload : {};
  let total = 0;
  if (typeof source.system === 'string') total += source.system.length;
  const messages = Array.isArray(source.messages) ? source.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (typeof message.content === 'string') total += message.content.length;
    else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block && typeof block === 'object' && typeof block.text === 'string') total += block.text.length;
        else if (block) total += 1;
      }
    }
    if (Array.isArray(message.toolCalls)) {
      for (const call of message.toolCalls) {
        if (!call || typeof call !== 'object') continue;
        if (typeof call.arguments === 'string') total += call.arguments.length;
        else if (call.arguments && typeof call.arguments === 'object') {
          try { total += JSON.stringify(call.arguments).length; } catch { /* 忽略不可序列化参数 */ }
        }
      }
    }
  }
  return total;
}

function buildSummary(info) {
  const { action, level, reason, categories, details, secrets, incognito } = info;
  const categoryText = categories.length ? describeCategories(categories, details) : '';
  const secretText = secrets.length ? describeSecrets(secrets) : '';
  if (action === DECISIONS.DENY) {
    return reason === POLICY_REASONS.RUNTIME_MODE ? EGRESS_READONLY_DENY_MESSAGE : EGRESS_DENY_MESSAGE;
  }
  if (action === DECISIONS.CONFIRM) {
    const head = level === 'L1' ? '请求发送页面公开内容（L1）' : '请求发送敏感数据（L2）';
    const parts = [head + (categoryText ? '：' + categoryText : '')];
    if (secretText) parts.push(`其中 ${secretText} 机密已脱敏`);
    if (incognito) parts.push('无痕模式下仅可逐次确认且只能发送脱敏版本');
    return parts.join('；');
  }
  if (action === DECISIONS.REDACT) {
    const parts = [secretText ? `检测到 ${secretText} 机密数据，已脱敏为占位符` : '机密数据已脱敏为占位符'];
    if (categoryText) parts.push(`敏感数据类别：${categoryText}`);
    return parts.join('；') + '，脱敏后发送';
  }
  // allow
  if (categories.length) {
    const label = REASON_LABELS[reason] || reason;
    const parts = [`已按策略（${label}）放行敏感数据（${level}）：${categoryText}`];
    if (secretText) parts.push(`其中 ${secretText} 机密已脱敏`);
    return parts.join('；');
  }
  if (secretText) return `检测到 ${secretText} 机密数据，已脱敏后发送`;
  if (level === 'L0') return '仅发送公开内容（系统提示、工具定义与对话文本）';
  return `发送页面公开内容（${level}），未检测到机密或敏感数据`;
}

/**
 * 计算外发方案（纯函数，不做 IO/确认）。
 * @param {object} payload 最终请求视图 { system, messages, tools }
 * @param {object} ctx { mode, runtimeMode, incognito, origin, siteRule, sessionGrant, switches }
 *   sessionGrant 可为授权对象或函数 (level, grantKey) => grant（供闸门按 egressGrantKey(level, origin) 查询）。
 * @returns {{action:string,reason:string,level:string,categories:string[],findings:object,redactedPayload:object,rawPayload:object,payload:object,requires:object,preview:object,summary:string}}
 */
function planEgress(payload, ctx) {
  const options = ctx && typeof ctx === 'object' ? ctx : {};
  const source = payload && typeof payload === 'object' ? payload : {};
  const scan = scanPayload(source);
  const classification = classifyL2(source);
  const categories = classification.categories;
  const details = classification.details;
  const secrets = scan.secrets;

  const hasContent = (typeof source.system === 'string' && source.system.length > 0)
    || (Array.isArray(source.messages) && source.messages.length > 0);
  let level = 'L0';
  if (categories.length) level = 'L2';
  else if (secrets.length) level = 'L3';
  else if (hasContent) level = 'L1';

  const origin = normalizeOrigin(options.origin) || '';
  let sessionGrant = options.sessionGrant;
  if (typeof sessionGrant === 'function') {
    try {
      sessionGrant = sessionGrant(level, egressGrantKey(level, origin));
    } catch {
      sessionGrant = undefined;
    }
  }
  const decision = resolveEgressDecision({
    level,
    categories,
    mode: options.mode,
    runtimeMode: options.runtimeMode,
    incognito: options.incognito === true,
    origin: origin || undefined,
    siteRule: options.siteRule ?? null,
    sessionGrant: sessionGrant ?? null,
    switches: options.switches,
  });

  let action = DECISIONS.ALLOW;
  if (decision.action === DECISIONS.DENY) action = DECISIONS.DENY;
  else if (decision.action === DECISIONS.CONFIRM) action = DECISIONS.CONFIRM;
  else if (decision.action === DECISIONS.REDACT) action = DECISIONS.REDACT;

  const policyConfirm = decision.requires?.confirm || null;
  const confirm = action === DECISIONS.CONFIRM && policyConfirm
    ? {
        scopes: Array.isArray(policyConfirm.scopes) ? policyConfirm.scopes.slice() : [],
        allowRaw: policyConfirm.allowRaw === true,
        preview: true,
      }
    : null;

  const preview = {
    chars: countPayloadChars(scan.redactedPayload),
    totalChars: countPayloadChars(source),
    categories: categories.map(id => ({ id, count: details[id] || 0 })),
    secretCounts: { ...scan.redactionCounts },
  };
  const summary = buildSummary({
    action,
    level,
    reason: decision.reason,
    categories,
    details,
    secrets,
    incognito: options.incognito === true,
  });

  return {
    action,
    reason: decision.reason,
    level,
    categories: categories.slice(),
    findings: { secrets, details: { ...details } },
    redactedPayload: scan.redactedPayload,
    rawPayload: scan.rawWithSecretsRedacted,
    payload: scan.redactedPayload,
    requires: {
      confirm,
      grantKey: decision.requires?.grantKey || egressGrantKey(level, origin),
    },
    preview,
    summary,
  };
}

// ---------------------------------------------------------------------------
// 四、出站闸门：供 ai.js beforeSend 接入（所有副作用经注入回调）
// ---------------------------------------------------------------------------

/**
 * 创建出站闸门。beforeSend(payload, ctx) 返回 { payload } 或 { error }。
 * @param {object} [options]
 * @param {() => object} [options.getPolicy] 返回策略设置（mode / switches / siteRules），缺省/异常按 standard 默认
 * @param {(key:string) => object|undefined} [options.getSessionGrant] 按 egressGrantKey(level, origin) 查询会话授权
 * @param {(origin:string) => object|null} [options.getSiteRule] 查询站点规则；缺省用 settings.siteRules 匹配
 * @param {(info:object) => Promise<{allowed:boolean,decision?:string,timedOut?:boolean}>} [options.requestConfirm] 确认回调
 * @param {(entry:object) => void} [options.onAudit] 审计回调（条目不含敏感原文）
 * @param {(info:object) => void} [options.onGrant] 写入会话授权（scope='session-site'）
 * @param {(info:object) => void} [options.onSiteRule] 写入持久站点规则（egress='allow'）
 * @param {() => number} [options.now] 时间戳注入（测试用）
 * @returns {{beforeSend: (payload:object, ctx?:object) => Promise<{payload:object}|{error:string}>}}
 */
function createEgressGate(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const getPolicy = typeof opts.getPolicy === 'function' ? opts.getPolicy : () => null;
  const getSessionGrant = typeof opts.getSessionGrant === 'function' ? opts.getSessionGrant : () => undefined;
  const getSiteRule = typeof opts.getSiteRule === 'function' ? opts.getSiteRule : null;
  const requestConfirm = typeof opts.requestConfirm === 'function' ? opts.requestConfirm : null;
  const onAudit = typeof opts.onAudit === 'function' ? opts.onAudit : null;
  const onGrant = typeof opts.onGrant === 'function' ? opts.onGrant : null;
  const onSiteRule = typeof opts.onSiteRule === 'function' ? opts.onSiteRule : null;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  const audit = entry => {
    if (!onAudit) return;
    try { onAudit(entry); } catch { /* 审计失败不影响外发判定 */ }
  };

  async function beforeSend(payload, ctx) {
    const context = ctx && typeof ctx === 'object' ? ctx : {};
    const incognito = context.incognito === true;
    const origin = normalizeOrigin(context.origin) || '';
    let settings = null;
    try { settings = getPolicy() || null; } catch { settings = null; }

    let plan;
    try {
      let siteRule;
      if (context.siteRule !== undefined) siteRule = context.siteRule;
      else if (getSiteRule) siteRule = getSiteRule(origin);
      else siteRule = matchSiteRule(settings, origin);
      plan = planEgress(payload, {
        mode: settings?.mode,
        runtimeMode: context.runtimeMode,
        incognito,
        origin,
        siteRule,
        switches: settings?.switches,
        sessionGrant: (level, key) => {
          try { return getSessionGrant(key); } catch { return undefined; }
        },
      });
    } catch {
      audit({ kind: 'egress', at: now(), origin: origin || null, incognito, outcome: 'blocked', reason: 'egress-error', summary: '外发检测失败，已拒绝发送' });
      return { error: EGRESS_SCAN_FAILED_MESSAGE };
    }

    const baseAudit = {
      kind: 'egress',
      at: now(),
      origin: origin || null,
      incognito,
      runtimeMode: typeof context.runtimeMode === 'string' ? context.runtimeMode : null,
      level: plan.level,
      action: plan.action,
      reason: plan.reason,
      categories: plan.categories.slice(),
      details: { ...plan.findings.details },
      secrets: plan.findings.secrets.map(item => ({ ...item })),
      summary: plan.summary,
    };

    // 放行 / 恒脱敏：一律发送 redactedPayload（L3 原文永不外发）。
    if (plan.action === DECISIONS.ALLOW || plan.action === DECISIONS.REDACT) {
      const outcome = (plan.action === DECISIONS.REDACT || plan.findings.secrets.length > 0) ? 'redacted' : 'allowed';
      audit({ ...baseAudit, outcome, decision: null, grantScope: null });
      return { payload: plan.redactedPayload };
    }

    if (plan.action === DECISIONS.DENY) {
      audit({ ...baseAudit, outcome: 'blocked', decision: null, grantScope: null });
      return { error: plan.reason === POLICY_REASONS.RUNTIME_MODE ? EGRESS_READONLY_DENY_MESSAGE : EGRESS_DENY_MESSAGE };
    }

    // confirm：必须经确认回调；回调缺失/异常一律失败关闭（不发请求）。
    if (!requestConfirm) {
      audit({ ...baseAudit, outcome: 'blocked', decision: 'deny', grantScope: null });
      return { error: EGRESS_CONFIRM_UNAVAILABLE_MESSAGE };
    }
    let result;
    try {
      result = await requestConfirm({
        kind: 'egress',
        level: plan.level,
        categories: plan.categories.slice(),
        requires: plan.requires,
        findings: plan.findings,
        preview: plan.preview,
        summary: plan.summary,
        origin: origin || null,
        incognito,
      });
    } catch {
      audit({ ...baseAudit, outcome: 'blocked', decision: 'error', grantScope: null });
      return { error: EGRESS_CONFIRM_FAILED_MESSAGE };
    }

    const rawDecision = typeof result?.decision === 'string' ? result.decision.trim() : '';
    if (result?.timedOut === true || rawDecision === 'timeout') {
      audit({ ...baseAudit, outcome: 'timeout', decision: 'timeout', grantScope: null });
      return { error: EGRESS_CONFIRM_TIMEOUT_MESSAGE };
    }
    const approvedDecisions = ['allow', 'allow-redacted', 'allow-raw', 'allow-session', 'allow-site'];
    if (rawDecision === 'deny' || result?.allowed === false || (result?.allowed !== true && !approvedDecisions.includes(rawDecision))) {
      audit({ ...baseAudit, outcome: 'denied', decision: rawDecision || 'deny', grantScope: null });
      return { error: EGRESS_CONFIRM_DENIED_MESSAGE };
    }
    const decision = approvedDecisions.includes(rawDecision) ? rawDecision : 'allow-redacted';
    const confirmRequires = plan.requires.confirm || { scopes: [], allowRaw: false };
    const scopes = Array.isArray(confirmRequires.scopes) ? confirmRequires.scopes : [];
    const allowRaw = confirmRequires.allowRaw === true && !incognito;
    const redactedOutcome = plan.findings.secrets.length > 0 ? 'redacted' : 'allowed';

    // 原样发送：仅当策略 allowRaw=true 且非无痕；发送 rawPayload（L3 仍已脱敏，仅 L2 保留原文）。
    if (decision === 'allow-raw' && allowRaw) {
      audit({ ...baseAudit, outcome: plan.findings.secrets.length > 0 ? 'redacted' : 'allowed', decision, grantScope: CONFIRM_SCOPES.ONCE });
      return { payload: plan.rawPayload };
    }

    // 本会话该站点放行：需 scope 含 session-site、非无痕且当前站点为合法 http/https origin（禁止把会话授权落到 '*'）。
    if (decision === 'allow-session' && scopes.includes(CONFIRM_SCOPES.SESSION_SITE) && !incognito && origin) {
      if (onGrant) {
        try {
          onGrant({
            key: plan.requires.grantKey || egressGrantKey(plan.level, origin),
            scope: CONFIRM_SCOPES.SESSION_SITE,
            level: plan.level,
            origin,
            categories: plan.categories.slice(),
          });
        } catch { /* 授权写入失败不影响本次脱敏发送 */ }
      }
      audit({ ...baseAudit, outcome: redactedOutcome, decision, grantScope: CONFIRM_SCOPES.SESSION_SITE });
      return { payload: plan.redactedPayload };
    }

    // 持久站点规则放行：需 scope 含 site-rule、非无痕且当前站点为合法 origin。
    if (decision === 'allow-site' && scopes.includes(CONFIRM_SCOPES.SITE_RULE) && !incognito && origin) {
      if (onSiteRule) {
        try { onSiteRule({ origin, egress: 'allow' }); } catch { /* 规则写入失败不影响本次脱敏发送 */ }
      }
      audit({ ...baseAudit, outcome: redactedOutcome, decision, grantScope: CONFIRM_SCOPES.SITE_RULE });
      return { payload: plan.redactedPayload };
    }

    // allow / allow-redacted / 不允许的放行类型（allowRaw=false、无痕、scope 不足）→ 一律发送脱敏版本。
    audit({ ...baseAudit, outcome: redactedOutcome, decision, grantScope: null });
    return { payload: plan.redactedPayload };
  }

  return { beforeSend };
}

module.exports = {
  scanPayload,
  classifyL2,
  planEgress,
  createEgressGate,
  // 便于集成与测试的常量/辅助
  TOOL_L2_CATEGORY,
  CATEGORY_LABELS,
  SECRET_LABELS,
  EGRESS_DENY_MESSAGE,
  EGRESS_READONLY_DENY_MESSAGE,
  EGRESS_CONFIRM_DENIED_MESSAGE,
  EGRESS_CONFIRM_TIMEOUT_MESSAGE,
  EGRESS_IMAGE_OMITTED_TEXT,
  restorePiiPlaceholders,
};
