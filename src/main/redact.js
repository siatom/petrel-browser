'use strict';

// 统一脱敏内核（S3 抽取 + S4 扩展）。
//
// 两套口径并存：
// 1. 旧 API（redactValue/redactParamString/redactText/redactBody/redactUrl/redactHeaders）
//    保持网络抓包既有行为，敏感值输出 `[已脱敏]`，SAFE_KEY/SAFE_PARAM 与截断规则不变；
// 2. 新 API（redactData/redactPageText/redactPageUrl/redactToolOutput）输出
//    `<已脱敏:类别#序号>` 占位符（序号按类别在单次调用内递增，从 1 开始），
//    覆盖 L3_KINDS（password/cookie/authorization/token/apikey/privateKey/idNumber/bankCard 等）
//    与 PII（email/phone/address）。

const { L3_KINDS, REDACT_PLACEHOLDER, formatPlaceholder } = require('../shared/agent-policy');

// ---------------------------------------------------------------------------
// 一、旧 API（网络抓包兼容路径，行为必须与抽取前完全一致）
// ---------------------------------------------------------------------------

const MAX_PARSE_LENGTH = 1024 * 1024;
const REDACTED = REDACT_PLACEHOLDER.LEGACY_MARKER;
const SENSITIVE_HEADER = /auth|cookie|token|secret|password|passwd|pwd|session|csrf|xsrf|api[-_]?key|credential|signature/i;
const SENSITIVE_KEY = /password|passwd|passcode|^pwd$|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature|^sign$|^sig$/i;
const SENSITIVE_PARAM = /password|passwd|passcode|^pwd$|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature|^sign$|^sig$|^code$|^key$|^ticket$|^st$/i;
// JSON 中这些字段名虽然命中关键词但只是元信息，保留原值方便模型理解结构。
const SAFE_KEY = /^(?:token_?type|token_?count|token_?limit|has_?password|password_?strength|session_?count|secret_?count|authorized)$/i;
// OAuth/PKCE 查询参数中的公开字段，不属于敏感信息。
const SAFE_PARAM = /^(?:code_challenge|code_challenge_method|code_verifier|response_type|grant_type|scope|client_id|redirect_uri|state)$/i;
const SENSITIVE_TEXT = /("?[A-Za-z0-9_.-]*(?:password|passwd|pwd|passcode|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature)[A-Za-z0-9_.-]*"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^,;&}\]\s]+)/gi;

function isSensitiveKey(key) {
  const name = String(key ?? '').trim();
  if (!name || SAFE_KEY.test(name)) return false;
  return SENSITIVE_KEY.test(name);
}

function redactValue(value, depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1);
  }
  return out;
}

// 对 key=value&... 形式的查询串或表单体按键脱敏。
function redactParamString(text) {
  const input = String(text ?? '');
  if (!input) return input;
  let changed = false;
  const output = input.split('&').map(pair => {
    const index = pair.indexOf('=');
    if (index <= 0) return pair;
    const key = pair.slice(0, index);
    let decoded = key;
    try {
      decoded = decodeURIComponent(key.replace(/\+/g, ' '));
    } catch {
      // 保留原始键名判断。
    }
    if (SAFE_PARAM.test(decoded) || !SENSITIVE_PARAM.test(decoded)) return pair;
    changed = true;
    return key + '=' + encodeURIComponent(REDACTED);
  });
  return changed ? output.join('&') : input;
}

function redactText(text) {
  return String(text ?? '').replace(SENSITIVE_TEXT, (_match, prefix) => prefix + '"' + REDACTED + '"');
}

function redactBody(raw, mimeType) {
  if (typeof raw !== 'string' || !raw) return raw;
  const type = String(mimeType || '').toLowerCase();
  const trimmed = raw.trimStart();
  const looksJson = type.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[');
  if (looksJson && raw.length <= MAX_PARSE_LENGTH) {
    try {
      return JSON.stringify(redactValue(JSON.parse(raw)));
    } catch {
      // 非法 JSON 时退回文本脱敏。
    }
  }
  if (type.includes('x-www-form-urlencoded') || /^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)+$/.test(trimmed.slice(0, 512))) {
    return redactParamString(raw);
  }
  return redactText(raw);
}

function redactUrl(raw) {
  const value = String(raw ?? '');
  if (!value) return value;
  try {
    const url = new URL(value);
    let changed = false;
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
      changed = true;
    }
    if (url.search) {
      const query = url.search.slice(1);
      const next = redactParamString(query);
      if (next !== query) {
        url.search = '?' + next;
        changed = true;
      }
    }
    return changed ? url.href : value;
  } catch {
    return redactText(value);
  }
}

function redactHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADER.test(key) ? REDACTED : String(value).slice(0, 400);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 二、新 API：占位符脱敏（<已脱敏:类别#序号>）
// ---------------------------------------------------------------------------

const PLACEHOLDER_KINDS = Object.freeze([...L3_KINDS, 'email', 'phone', 'address']);
const KIND_SET = new Set(PLACEHOLDER_KINDS);
const PLACEHOLDER_FULL = /^<已脱敏:[\w-]+#\d+>$/;
const PLACEHOLDER_SOURCE = '<已脱敏:[\\w-]+#\\d+>';
const MAX_DATA_DEPTH = 24;
const TOO_DEEP_MARKER = '[嵌套过深已截断]';

function normalizeKind(kind) {
  const name = String(kind ?? '').trim();
  return KIND_SET.has(name) ? name : 'token';
}

/** 创建一次脱敏调用的占位符上下文：同一类别序号从 1 递增。 */
function createRedactionContext() {
  const counters = Object.create(null);
  return {
    placeholder(kind) {
      const name = normalizeKind(kind);
      const next = (counters[name] || 0) + 1;
      counters[name] = next;
      return formatPlaceholder(name, next);
    },
    counts() {
      return { ...counters };
    },
  };
}

function isPlaceholder(value) {
  return typeof value === 'string' && PLACEHOLDER_FULL.test(value.trim());
}

/** 字段名 → L3 类别（沿用并适度扩展 SENSITIVE_KEY；SAFE_KEY 始终保留原值）。 */
function kindForSensitiveKey(key) {
  const name = String(key ?? '').trim();
  if (!name || SAFE_KEY.test(name)) return '';
  if (/private[-_]?key|privatekey/i.test(name)) return 'privateKey';
  if (/password|passwd|passcode|(?:^|[_\-.])pwd(?:$|[_\-.])/i.test(name)) return 'password';
  if (/cookie/i.test(name)) return 'cookie';
  if (/authorization/i.test(name)) return 'authorization';
  if (/api[-_]?key|apikey|access[-_]?key|accesskey|app[-_]?key|appkey|secret[-_]?key|secretkey/i.test(name)) return 'apikey';
  if (/token|session|csrf|xsrf|jwt|credential|signature|(?:^|[_\-.])sign(?:$|[_\-.])|(?:^|[_\-.])sig(?:$|[_\-.])/i.test(name)) return 'token';
  if (/secret/i.test(name)) return 'token';
  if (SENSITIVE_KEY.test(name)) return 'token';
  return '';
}

const SAFE_PII_KEY = /^(?:has_?(?:email|phone|address|mobile)|(?:email|phone|address|mobile)_?(?:verified|valid|count|format)|is_?(?:email|phone|address|mobile))$/i;

/** 字段名 → PII 类别（email/phone/idNumber/bankCard/address）。 */
function kindForPiiKey(key) {
  const name = String(key ?? '').trim();
  if (!name || SAFE_PII_KEY.test(name)) return '';
  if (/e-?mail|邮箱|邮件地址/i.test(name)) return 'email';
  if (/mobile|cellphone|phone|telephone|手机号码|手机号|手机|联系电话|电话/i.test(name) || /(?:^|[_\-.])tel(?:$|[_\-.])/i.test(name)) return 'phone';
  if (/id[-_]?card|id[-_]?number|idcard|identity[-_]?(?:card|number)|national[-_]?id|citizen[-_]?id|身份证|证件号/i.test(name)) return 'idNumber';
  if (/bank[-_]?card|bankcard|card[-_]?no|card[-_]?number|cardno|银行卡|卡号/i.test(name)) return 'bankCard';
  if (/^(?:address|addr)(?:$|[_\-.0-9A-Z])/i.test(name) ||
    /(?:shipping|billing|home|mailing|street|delivery|contact|residential)Address$/i.test(name) ||
    /(?:^|[_\-.])addr(?:ess)?(?:$|[_\-.])/i.test(name) ||
    /地址|住址/.test(name)) return 'address';
  return '';
}

function kindForFieldKey(key) {
  return kindForSensitiveKey(key) || kindForPiiKey(key);
}

/** 查询参数/表单字段名 → 类别（SAFE_PARAM 保留原值，扩展了旧 PARAM 词表）。 */
function kindForParamKey(key) {
  const name = String(key ?? '').trim();
  if (!name || SAFE_PARAM.test(name)) return '';
  const sensitive = kindForSensitiveKey(name);
  if (sensitive) return sensitive;
  if (/^(?:code|ticket|st)$/i.test(name)) return 'token';
  if (/^key$/i.test(name)) return 'apikey';
  return kindForPiiKey(name);
}

function kindForChineseKey(key) {
  if (/密码|口令/.test(key)) return 'password';
  if (/验证码|令牌|授权码/.test(key)) return 'token';
  if (/密钥/.test(key)) return 'apikey';
  if (/私钥/.test(key)) return 'privateKey';
  if (/身份证/.test(key)) return 'idNumber';
  if (/银行卡/.test(key)) return 'bankCard';
  if (/手机/.test(key)) return 'phone';
  if (/邮箱/.test(key)) return 'email';
  if (/地址|住址/.test(key)) return 'address';
  return '';
}

function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index--) {
    const code = digits.charCodeAt(index) - 48;
    if (code < 0 || code > 9) return false;
    let value = code;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

// --- 文本模式（全部带边界与量词上限，避免回溯爆炸） ---

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_HEAD = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const JWT_TOKEN = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{4,4096}(?![A-Za-z0-9_-])/g;
const API_KEY_TOKEN = /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,512}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,512}|gh[pousr]_[A-Za-z0-9]{20,512}|github_pat_[A-Za-z0-9_]{20,512}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,512}|xox[baprs]-[A-Za-z0-9-]{10,512}|glpat-[A-Za-z0-9_-]{16,512})/g;
const COOKIE_HEADER = /\b((?:set-)?cookie)(\s*[:=]\s*)([^\r\n]{1,4096})/gi;
const SENSITIVE_KV = /(?<![A-Za-z0-9_.-])("?[A-Za-z0-9_.-]{0,64}(?:password|passwd|pwd|passcode|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature)[A-Za-z0-9_.-]{0,64}"?)(\s*[:=]\s*)("(?:[^"\\\r\n]|\\[^\r\n]){0,4096}"|'(?:[^'\\\r\n]|\\[^\r\n]){0,1024}'|[Bb]earer\s+[A-Za-z0-9._~+/=-]{4,4096}|[Bb]asic\s+[A-Za-z0-9+/=]{4,4096}|[^,;&}\]\s\r\n]{1,1024})/gi;
const CN_SENSITIVE_KV = /(密码|口令|验证码|令牌|密钥|私钥|授权码|身份证号码|身份证号|身份证|银行卡号|银行卡|手机号码|手机号|手机|邮箱地址|电子邮箱|邮箱|收货地址|通讯地址|联系地址|居住地址|家庭住址|现住址|寄送地址|地址|住址)(\s*[:：=]\s*)("(?:[^"\\\r\n]|\\[^\r\n]){0,1024}"|'(?:[^'\\\r\n]|\\[^\r\n]){0,512}'|[^,;&}\]\s\r\n，。；;]{1,256})/g;
const PII_KV = /(?<![A-Za-z0-9_.-])("?[A-Za-z0-9_.-]{0,48}(?:e-?mail|phone|mobile|telephone|cellphone|id[-_]?card|id[-_]?number|identity[-_]?(?:card|number)|bank[-_]?card|card[-_]?number|address|addr)[A-Za-z0-9_.-]{0,48}"?)(\s*[:=]\s*)("(?:[^"\\\r\n]|\\[^\r\n]){0,1024}"|'(?:[^'\\\r\n]|\\[^\r\n]){0,512}'|[^,;&}\]\s\r\n]{1,512})/gi;
// 英文地址字段（结构化字段名形式）允许包含空格，遇到其他字段标签或分隔符即停止。
const EN_ADDRESS_LABEL = /\b(address|addr)(\s*[:=]\s*)([^\r\n,;|:：]{2,80}?)(?=\s*(?:[,;|:：\r\n]|$|\b(?:phone|email|tel|mobile|name|zip|postal|city|country|state)\b\s*[:=]))/gi;
const CN_ADDRESS_LABEL = /(收货地址|通讯地址|联系地址|居住地址|家庭住址|现住址|寄送地址|(?<!邮箱)(?<!邮件)地址|住址)(\s*[:：]\s*)([^\r\n，,;；|:：\s]{2,40}(?:\s(?!电话|手机|邮箱|姓名|邮编|联系|QQ|微信|传真|Tel|Phone|Email)[^\r\n，,;；|:：\s]{1,30}){0,3})/g;
const BEARER_TOKEN = /\b([Bb][Ee][Aa][Rr][Ee][Rr])(\s+)([A-Za-z0-9._~+/=-]{6,4096})(?![A-Za-z0-9._~+/=-])/g;
const BASIC_TOKEN = /\b([Bb][Aa][Ss][Ii][Cc])(\s+)([A-Za-z0-9+/=]{8,4096})(?![A-Za-z0-9+/=])/g;
const ID_NUMBER = /(?<![0-9A-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g;
const PHONE_NUMBER = /(?<![0-9A-Za-z])(?:\+?86[- ]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?![0-9A-Za-z])/g;
const BANK_CARD = /(?<![0-9A-Za-z._-])(?:[2-6]\d{3}(?:[ -]\d{4}){2,3}(?:[ -]?\d{1,3})?|[2-6]\d{12,18})(?![0-9A-Za-z._-])/g;
const EMAIL_ADDRESS = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}[A-Za-z]{2,24}/g;

// 轻量前置判断，避免对大段无关文本执行复杂正则。
const HINT_BEGIN = '-----BEGIN';
const HINT_JWT = 'eyJ';
const HINT_API_KEY = /(?:sk-|sk_|rk_|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-|glpat-)/;
const HINT_COOKIE = /cookie/i;
const HINT_SENSITIVE_KV = /(?:password|passwd|pwd|passcode|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature)/i;
const HINT_PII_KV = /(?:e-?mail|phone|mobile|telephone|cellphone|id[-_]?card|id[-_]?number|identity[-_]?(?:card|number)|bank[-_]?card|card[-_]?number|address|addr)[A-Za-z0-9_.-]{0,48}"?\s*[:=]/i;
const HINT_EN_ADDRESS = /\b(?:address|addr)\s*[:=]/i;
const HINT_CN_KV = /[密码口令验证码令牌密钥私钥授权码身份证银行卡手机邮箱地址住址]/;
const HINT_AUTH = /(?:bearer|basic)\s/i;
const HINT_ID = /\d{17}[\dXx]/;
const HINT_PHONE = /1[3-9]\d[ -]?\d{4}[ -]?\d{4}/;
const HINT_BANK = /\d{13}|\d{4}[ -]\d{4}[ -]\d{4}/;

function replacePem(text, ctx) {
  let out = text.replace(PEM_BLOCK, () => ctx.placeholder('privateKey'));
  out = out.replace(PEM_HEAD, () => ctx.placeholder('privateKey'));
  return out;
}

function replaceJwt(text, ctx) {
  return text.replace(JWT_TOKEN, () => ctx.placeholder('token'));
}

function replaceApiKeys(text, ctx) {
  return text.replace(API_KEY_TOKEN, () => ctx.placeholder('apikey'));
}

function replaceCookieHeaders(text, ctx) {
  return text.replace(COOKIE_HEADER, (match, key, sep, value) => {
    if (isPlaceholder(value)) return match;
    // 已有占位符前缀（重复脱敏）时保持原样。
    if (value.trim().startsWith(REDACT_PLACEHOLDER.PREFIX)) return match;
    return key + sep + ctx.placeholder('cookie');
  });
}

function replaceSensitiveKeyValues(text, ctx) {
  return text.replace(SENSITIVE_KV, (match, rawKey, sep, value) => {
    const keyName = rawKey.replace(/^["']|["']$/g, '');
    const kind = kindForSensitiveKey(keyName);
    if (!kind) return match;
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      const inner = value.length > 1 ? value.slice(1, -1) : '';
      if (isPlaceholder(inner)) return match;
      return rawKey + sep + quote + ctx.placeholder(kind) + quote;
    }
    if (isPlaceholder(value)) return match;
    if (value.trim().startsWith(REDACT_PLACEHOLDER.PREFIX)) return match;
    return rawKey + sep + ctx.placeholder(kind);
  });
}

function replacePiiKeyValues(text, ctx) {
  return text.replace(PII_KV, (match, rawKey, sep, value) => {
    const keyName = rawKey.replace(/^["']|["']$/g, '');
    const kind = kindForPiiKey(keyName);
    if (!kind) return match;
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      const inner = value.length > 1 ? value.slice(1, -1) : '';
      if (isPlaceholder(inner)) return match;
      return rawKey + sep + quote + ctx.placeholder(kind) + quote;
    }
    if (isPlaceholder(value)) return match;
    if (value.trim().startsWith(REDACT_PLACEHOLDER.PREFIX)) return match;
    return rawKey + sep + ctx.placeholder(kind);
  });
}

function replaceEnAddresses(text, ctx) {
  return text.replace(EN_ADDRESS_LABEL, (match, key, sep, value) => {
    if (isPlaceholder(value)) return match;
    if (value.trim().startsWith(REDACT_PLACEHOLDER.PREFIX)) return match;
    return key + sep + ctx.placeholder('address');
  });
}

function replaceChineseKeyValues(text, ctx) {
  return text.replace(CN_SENSITIVE_KV, (match, key, sep, value) => {
    const kind = kindForChineseKey(key);
    if (!kind) return match;
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      const inner = value.length > 1 ? value.slice(1, -1) : '';
      if (isPlaceholder(inner)) return match;
      return key + sep + quote + ctx.placeholder(kind) + quote;
    }
    if (isPlaceholder(value)) return match;
    if (value.trim().startsWith(REDACT_PLACEHOLDER.PREFIX)) return match;
    return key + sep + ctx.placeholder(kind);
  });
}

function replaceChineseAddresses(text, ctx) {
  return text.replace(CN_ADDRESS_LABEL, (match, key, sep, value) => {
    if (isPlaceholder(value)) return match;
    if (value.trim().startsWith(REDACT_PLACEHOLDER.PREFIX)) return match;
    return key + sep + ctx.placeholder('address');
  });
}

function replaceAuthSchemes(text, ctx) {
  let out = text.replace(BEARER_TOKEN, (match, scheme, sep, token) => {
    // 纯字母单词（如 "Bearer authentication" 这类说明文字）不视为凭据。
    if (!/[0-9._~+/=-]/.test(token)) return match;
    return scheme + sep + ctx.placeholder('authorization');
  });
  out = out.replace(BASIC_TOKEN, (match, scheme, sep, token) => {
    // Basic 凭据（base64 或 base64url）需含数字/符号或至少两个大写字母，避免误伤 "Basic Authentication" 这类说明文字。
    const upper = (token.match(/[A-Z]/g) || []).length;
    if (!/[0-9+/=]/.test(token) && upper < 2) return match;
    if (!/[a-z]/.test(token) && !/[0-9+/=]/.test(token)) return match;
    return scheme + sep + ctx.placeholder('authorization');
  });
  return out;
}

function replaceIdNumbers(text, ctx) {
  return text.replace(ID_NUMBER, () => ctx.placeholder('idNumber'));
}

function replacePhones(text, ctx) {
  return text.replace(PHONE_NUMBER, () => ctx.placeholder('phone'));
}

function replaceBankCards(text, ctx) {
  return text.replace(BANK_CARD, match => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) return match;
    if (digits[0] < '2' || digits[0] > '6') return match;
    // 13–15 位需要 Luhn 校验兜底，避免把时间戳/普通长数字误判为卡号。
    if (digits.length <= 15 && !luhnValid(digits)) return match;
    return ctx.placeholder('bankCard');
  });
}

function replaceEmails(text, ctx) {
  return text.replace(EMAIL_ADDRESS, () => ctx.placeholder('email'));
}

/** 纯文本模式脱敏：密钥/PII → 占位符，结构与可读文案保留。 */
function redactTextWithPlaceholders(text, ctx) {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  let out = text;
  // 顺序：先结构化头/键值（避免 Bearer/JWT 被提前拆开），再独立令牌模式，最后 PII 数字/邮箱。
  if (out.includes(HINT_BEGIN)) out = replacePem(out, ctx);
  if (HINT_COOKIE.test(out)) out = replaceCookieHeaders(out, ctx);
  if (HINT_SENSITIVE_KV.test(out)) out = replaceSensitiveKeyValues(out, ctx);
  if (HINT_EN_ADDRESS.test(out)) out = replaceEnAddresses(out, ctx);
  if (HINT_PII_KV.test(out)) out = replacePiiKeyValues(out, ctx);
  if (HINT_AUTH.test(out)) out = replaceAuthSchemes(out, ctx);
  if (out.includes('地址') || out.includes('住址')) out = replaceChineseAddresses(out, ctx);
  if (HINT_CN_KV.test(out)) out = replaceChineseKeyValues(out, ctx);
  if (out.includes(HINT_JWT)) out = replaceJwt(out, ctx);
  if (HINT_API_KEY.test(out)) out = replaceApiKeys(out, ctx);
  if (HINT_ID.test(out)) out = replaceIdNumbers(out, ctx);
  if (HINT_PHONE.test(out)) out = replacePhones(out, ctx);
  if (HINT_BANK.test(out)) out = replaceBankCards(out, ctx);
  if (out.includes('@')) out = replaceEmails(out, ctx);
  return out;
}

/** 保留占位符原文、其余部分做 URI 编码（用于 query 值回填）。 */
function encodePreservingPlaceholders(text) {
  const pattern = new RegExp(PLACEHOLDER_SOURCE, 'g');
  let out = '';
  let last = 0;
  let match;
  while ((match = pattern.exec(text))) {
    out += encodeURIComponent(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  out += encodeURIComponent(text.slice(last));
  return out;
}

const MASK_PLACEHOLDER = /\u0000(\d+)\u0001/g;
const MASKED_FULL = /^\u0000\d+\u0001$/;

// 占位符本身含 `#` 等 URL 分隔符，URL 解析前先遮蔽，输出前还原，保证重复脱敏幂等。
function maskPlaceholders(text, store) {
  return String(text ?? '').replace(new RegExp(PLACEHOLDER_SOURCE, 'g'), match => {
    store.push(match);
    return '\u0000' + (store.length - 1) + '\u0001';
  });
}

function unmaskPlaceholders(text, store) {
  if (!store.length) return text;
  return text.replace(MASK_PLACEHOLDER, (match, index) => store[Number(index)] ?? match);
}

function redactQueryString(query, ctx) {
  if (!query) return query;
  return query.split('&').map(pair => {
    const index = pair.indexOf('=');
    if (index <= 0) {
      const redacted = redactTextWithPlaceholders(pair, ctx);
      return redacted;
    }
    const rawKey = pair.slice(0, index);
    const rawValue = pair.slice(index + 1);
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      // 保留原始键名判断。
    }
    const kind = kindForParamKey(decodedKey);
    if (kind) {
      if (isPlaceholder(rawValue) || MASKED_FULL.test(rawValue)) return rawKey + '=' + rawValue;
      return rawKey + '=' + ctx.placeholder(kind);
    }
    if (!rawValue) return pair;
    let next = redactTextWithPlaceholders(rawValue, ctx);
    if (next !== rawValue) return rawKey + '=' + next;
    let decodedValue = rawValue;
    try {
      decodedValue = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      return pair;
    }
    if (decodedValue === rawValue) return pair;
    next = redactTextWithPlaceholders(decodedValue, ctx);
    if (next === decodedValue) return pair;
    return rawKey + '=' + encodePreservingPlaceholders(next);
  }).join('&');
}

/**
 * 页面 URL 脱敏：去 userinfo、敏感 query/hash 参数占位、路径与参数值中的密钥/PII 模式脱敏。
 * 输出保持可读（占位符不编码），不保证仍是严格合法的可请求 URL。
 */
function redactPageUrl(raw, options = {}) {
  const ctx = options?.context || createRedactionContext();
  const value = String(raw ?? '');
  if (!value) return value;
  const store = [];
  let work = maskPlaceholders(value, store);
  // scheme://user:pass@host → scheme://host（去 userinfo）。
  work = work.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#@]*@/, '$1');
  let hash = '';
  const hashIndex = work.indexOf('#');
  if (hashIndex >= 0) {
    hash = work.slice(hashIndex);
    work = work.slice(0, hashIndex);
  }
  let query = '';
  const queryIndex = work.indexOf('?');
  if (queryIndex >= 0) {
    query = work.slice(queryIndex + 1);
    work = work.slice(0, queryIndex);
  }
  const base = redactTextWithPlaceholders(work, ctx);
  const nextQuery = query ? redactQueryString(query, ctx) : '';
  let nextHash = hash;
  if (hash) {
    const body = hash.slice(1);
    if (body && !body.startsWith('/') && /[=&]/.test(body)) {
      nextHash = '#' + redactQueryString(body, ctx);
    } else if (body) {
      const redacted = redactTextWithPlaceholders(body, ctx);
      nextHash = redacted === body ? hash : '#' + redacted;
    }
  }
  return unmaskPlaceholders(base + (query ? '?' + nextQuery : '') + nextHash, store);
}

function redactPageText(text, options = {}) {
  if (typeof text !== 'string') {
    if (typeof text === 'number' || typeof text === 'boolean') return String(text);
    return '';
  }
  if (!text) return text;
  const ctx = options?.context || createRedactionContext();
  return redactTextWithPlaceholders(text, ctx);
}

const URL_KEYS = /^(?:url|href|pageurl|page_url|location|link|action|endpoint)$/i;

function kindForElementValue(value) {
  const type = String(value?.type ?? '').trim().toLowerCase();
  if (type === 'password') return 'password';
  const autocomplete = String(value?.autocomplete ?? '').trim().toLowerCase();
  if (autocomplete === 'current-password' || autocomplete === 'new-password') return 'password';
  if (type === 'email') return 'email';
  if (type === 'tel') return 'phone';
  const byName = kindForFieldKey(value?.name) || kindForFieldKey(value?.id);
  return byName || '';
}

function redactDataNode(value, ctx, depth) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') return redactTextWithPlaceholders(value, ctx);
  if (type !== 'object') return value;
  if (depth >= MAX_DATA_DEPTH) return TOO_DEEP_MARKER;
  if (Array.isArray(value)) return value.map(item => redactDataNode(item, ctx, depth + 1));
  if (value instanceof Date) return value;
  const valueKind = kindForElementValue(value);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'value' && valueKind) {
      if (item === null || item === undefined) out[key] = item;
      else if (isPlaceholder(item)) out[key] = item;
      else out[key] = ctx.placeholder(valueKind);
      continue;
    }
    const kind = kindForFieldKey(key);
    if (kind) {
      if (item === null || item === undefined) out[key] = item;
      else if (isPlaceholder(item)) out[key] = item;
      else out[key] = ctx.placeholder(kind);
      continue;
    }
    if (typeof item === 'string' && item.length <= 8192 && URL_KEYS.test(key)) {
      out[key] = redactPageUrl(item, { context: ctx });
      continue;
    }
    out[key] = redactDataNode(item, ctx, depth + 1);
  }
  return out;
}

/** 深层对象脱敏：返回新对象，不修改入参；支持循环引用与超深结构（深度上限截断）。 */
function redactData(value, options = {}) {
  const ctx = options?.context || createRedactionContext();
  return redactDataNode(value, ctx, 0);
}

/**
 * 工具结果脱敏：outputString 为 json() 产出的 JSON 字符串。
 * 可解析时递归脱敏对象后重新 JSON.stringify（保持合法 JSON）；不可解析时按文本脱敏。
 */
function redactToolOutput(toolName, outputString) {
  const ctx = createRedactionContext();
  if (outputString === undefined || outputString === null) return outputString;
  if (typeof outputString !== 'string') {
    try {
      const text = JSON.stringify(redactDataNode(outputString, ctx, 0));
      return text === undefined ? 'null' : text;
    } catch {
      return redactTextWithPlaceholders(String(outputString), ctx);
    }
  }
  if (!outputString) return outputString;
  let parsed;
  let ok = false;
  try {
    parsed = JSON.parse(outputString);
    ok = true;
  } catch {
    ok = false;
  }
  if (!ok) {
    // 无法解析（如截断的半个 JSON）时整体按文本脱敏。
    return redactTextWithPlaceholders(outputString, ctx);
  }
  const redacted = redactDataNode(parsed, ctx, 0);
  try {
    const text = JSON.stringify(redacted);
    return text === undefined ? 'null' : text;
  } catch {
    return redactTextWithPlaceholders(outputString, ctx);
  }
}

module.exports = {
  // 旧 API（行为与抽取前一致）
  redactValue,
  redactParamString,
  redactText,
  redactBody,
  redactUrl,
  redactHeaders,
  isSensitiveKey,
  // 新 API
  redactData,
  redactPageText,
  redactPageUrl,
  redactToolOutput,
  redactTextWithPlaceholders,
  // 辅助导出
  createRedactionContext,
  kindForFieldKey,
  kindForParamKey,
  kindForSensitiveKey,
  kindForPiiKey,
  luhnValid,
  PLACEHOLDER_KINDS,
  REDACTED,
};
