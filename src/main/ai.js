const { randomUUID } = require('node:crypto');
const presets = require('../shared/ai-providers.json');
const { normalizeSpeechSelection, speechSelectionError, validateAudioPayload, transcribeAudio } = require('./speech');

// ---------------------------------------------------------------------------
// P3 / PF7 启动懒加载
// ---------------------------------------------------------------------------
// 顶层只保留 node:crypto 与 1.5KB 的供应商预设（纯数据，仅用于参数校验/预设匹配）。
// - encrypted-settings 会 require('electron')（safeStorage），只在 openAI() 打开设置文件时才需要；
// - i18n 会加载约 160KB 的中英文语言包 JSON，仅错误文案与提示需要。
// 二者改为首次使用时 require 并缓存，避免 require('ai.js') 承担设置/语言包/Electron 解析成本。
let i18nModule = null;
function t(key, vars) {
  if (!i18nModule) i18nModule = require('./i18n');
  return i18nModule.t(key, vars);
}
function openEncryptedSettings(file, normalize) {
  return require('./encrypted-settings').openEncryptedSettings(file, normalize);
}

const protocols = ['openai', 'anthropic', 'gemini', 'ollama'];
const localHosts = ['localhost', '127.0.0.1', '[::1]'];
const maxProviders = 64;
const maxModels = 100;

// 未配置预设的默认顺序（不含自定义入口；custom 始终作为新增入口固定在最后）。
const presetOrderIds = presets.filter(item => item.id !== 'custom').map(item => item.id);

function defaultPresetOrder() {
  return [...presetOrderIds];
}

// 宽松归一化持久化的预设顺序：保留合法且去重的预设 id，缺失的预设按默认顺序补齐；
// 用于兼容旧设置文件与预设列表变化（新增预设自动追加到末尾）。
function normalizePresetOrder(value) {
  const result = [];
  if (Array.isArray(value)) {
    for (const id of value) {
      if (typeof id === 'string' && presetOrderIds.includes(id) && !result.includes(id)) result.push(id);
    }
  }
  for (const id of presetOrderIds) {
    if (!result.includes(id)) result.push(id);
  }
  return result;
}

// ---------------------------------------------------------------------------
// A5 视觉能力：模型能力判定 + 多模态内容块映射
// ---------------------------------------------------------------------------

// Ollama 本地模型需按模型名识别视觉能力：llava/vision 等带视觉编码器的模型，以及原生多模态的 qwen3.5+ 系列
// （Ollama /api/show 对 qwen3.5 的 capabilities 含 vision）。
const OLLAMA_VISION_PATTERN = /llava|bakllava|vision|minicpm-v|moondream|gemma3|cogvlm|internvl|qwen[\w.-]*vl|qwen3\.[5-9]|llama[\w.-]*vision/i;
// 语义明确的图像 MIME；缺失/非法时按 PNG 处理。
const IMAGE_MIME_PATTERN = /^image\/[\w.+-]+$/;
const DEFAULT_IMAGE_MIME = 'image/png';

/**
 * 判断当前协议/模型是否支持图像输入（纯函数）。
 * - openai 兼容 / anthropic / gemini：默认支持（协议本身有无图像内容块的能力）；
 * - ollama：仅模型名命中视觉标记（llava、vision、minicpm-v、qwen-vl 等）时支持；
 * - 未知/缺失协议：不支持（返回 false，由调用方降级为文本）。
 * @param {string} protocol
 * @param {string} [model]
 * @param {boolean} [override] 显式覆盖（设置项或调用方已知能力时使用）
 * @returns {boolean}
 */
function supportsVision(protocol, model, override) {
  if (typeof override === 'boolean') return override;
  const name = String(protocol ?? '').trim().toLowerCase();
  if (name === 'openai' || name === 'anthropic' || name === 'gemini') return true;
  if (name === 'ollama') return OLLAMA_VISION_PATTERN.test(String(model ?? ''));
  return false;
}

function parseImageDataUrl(value) {
  if (typeof value !== 'string') return null;
  const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(value.trim());
  if (!match) return null;
  const data = match[2].replace(/\s+/g, '');
  return data ? { mimeType: match[1], data } : null;
}

/**
 * 归一化消息 content 为内容块数组（provider-neutral）：
 * - 纯字符串 → [{ type:'text', text }]；
 * - 数组：保留文本块，图像块支持 { type:'image', mimeType, data } 与 { type:'image_url', url:'data:image/...;base64,...' }；
 *   其它未知块忽略（不把非法结构送进协议请求体）。
 */
function toContentBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      const data = typeof block.data === 'string' ? block.data.replace(/\s+/g, '') : '';
      if (!data) continue;
      const mimeType = typeof block.mimeType === 'string' && IMAGE_MIME_PATTERN.test(block.mimeType) ? block.mimeType : DEFAULT_IMAGE_MIME;
      blocks.push({ type: 'image', mimeType, data });
    } else if (block.type === 'image_url') {
      const url = typeof block.url === 'string' ? block.url : (typeof block.image_url?.url === 'string' ? block.image_url.url : '');
      const parsed = parseImageDataUrl(url);
      if (parsed) blocks.push({ type: 'image', mimeType: parsed.mimeType, data: parsed.data });
    }
  }
  return blocks;
}

function hasImageContent(content) {
  return Array.isArray(content) && toContentBlocks(content).some(block => block.type === 'image');
}

// OpenAI 兼容：content 为数组时映射为 text / image_url(data URL) 内容块；纯文本消息保持字符串形状不变。
function openaiUserContent(content) {
  if (!Array.isArray(content)) return String(content ?? '');
  return toContentBlocks(content).map(block => (block.type === 'image'
    ? { type: 'image_url', image_url: { url: 'data:' + block.mimeType + ';base64,' + block.data } }
    : { type: 'text', text: block.text }));
}

// Anthropic：content 为数组时映射为 text / image(base64 source) 内容块。
function anthropicUserContent(content) {
  if (!Array.isArray(content)) return [{ type: 'text', text: String(content ?? '') }];
  return toContentBlocks(content).map(block => (block.type === 'image'
    ? { type: 'image', source: { type: 'base64', media_type: block.mimeType, data: block.data } }
    : { type: 'text', text: block.text }));
}

// Gemini：parts 数组，图像映射为 inlineData。
function geminiUserParts(content) {
  if (!Array.isArray(content)) return [{ text: String(content ?? '') }];
  return toContentBlocks(content).map(block => (block.type === 'image'
    ? { inlineData: { mimeType: block.mimeType, data: block.data } }
    : { text: block.text }));
}

// Ollama：图像放在消息的 images 数组（纯 base64），文本仍为 content 字符串；无图像时与纯文本形状一致。
function ollamaUserMessage(content) {
  if (!Array.isArray(content)) return { role: 'user', content: String(content ?? '') };
  const blocks = toContentBlocks(content);
  const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
  const item = { role: 'user', content: text };
  const images = blocks.filter(block => block.type === 'image').map(block => block.data);
  if (images.length) item.images = images;
  return item;
}

function normalizeLegacyAI(value) {
  const { provider, protocol, endpoint, key, model } = value ?? {};
  if (!presets.some(item => item.id === provider) || !protocols.includes(protocol) ||
      [endpoint, key, model].some(item => typeof item !== 'string') ||
      endpoint.length > 4096 || key.length > 8192 || model.length > 256 || !model.trim() || /[\r\n]/.test(key)) {
    throw new Error(t('ai.error.invalidSettings'));
  }
  const connection = validateConnection({ protocol, endpoint, key });
  return { provider, ...connection, model: model.trim() };
}

function validateConnection({ protocol, endpoint, key }) {
  if (!protocols.includes(protocol) || typeof endpoint !== 'string' || typeof key !== 'string' ||
      endpoint.length > 4096 || key.length > 8192 || /[\r\n]/.test(key)) {
    throw new Error(t('ai.error.invalidSettings'));
  }
  let url;
  try { url = new URL(endpoint); } catch { throw new Error(t('ai.error.invalidEndpoint')); }
  const local = localHosts.includes(url.hostname);
  if (!(url.protocol === 'https:' || local && url.protocol === 'http:') || url.username || url.password || url.hash) {
    throw new Error(t('ai.error.insecureEndpoint'));
  }
  if (!local && !key.trim()) throw new Error(t('ai.error.missingKey'));
  return { protocol, endpoint: endpoint.trim(), key: key.trim() };
}

function normalizeModel(value) {
  if (typeof value !== 'string') throw new Error(t('ai.error.invalidModel'));
  const model = value.trim();
  if (!model || model.length > 256 || /[\r\n]/.test(model)) throw new Error(t('ai.error.invalidModel'));
  return model;
}

function normalizeModels(value) {
  if (!Array.isArray(value) || !value.length || value.length > maxModels) {
    throw new Error(t('ai.error.noModels'));
  }
  const models = [];
  for (const item of value) {
    const model = normalizeModel(item);
    if (!models.includes(model)) models.push(model);
  }
  return models;
}

function normalizeProvider(value, id) {
  const source = value ?? {};
  const name = typeof source.name === 'string' ? source.name.trim() : '';
  if (!name || name.length > 128 || /[\r\n]/.test(name)) throw new Error(t('ai.error.invalidProviderName'));
  const connection = validateConnection({ protocol: source.protocol, endpoint: source.endpoint, key: source.key });
  const rawModels = source.models !== undefined ? source.models : typeof source.model === 'string' ? [source.model] : undefined;
  const models = normalizeModels(rawModels);
  const preset = typeof source.preset === 'string' && presets.some(item => item.id === source.preset) ? source.preset : 'custom';
  return { id, name, preset, ...connection, models, enabled: source.enabled === undefined ? true : Boolean(source.enabled) };
}

function normalizeSelection(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || typeof value.providerId !== 'string' || typeof value.model !== 'string' ||
      !value.providerId || value.providerId.length > 80 || !value.model.trim() || value.model.length > 256 || /[\r\n]/.test(value.model)) {
    throw new Error(t('ai.error.invalidTranslationModel'));
  }
  return { providerId: value.providerId, model: value.model.trim() };
}

function normalizeStore(value) {
  if (value && typeof value === 'object' && Array.isArray(value.providers)) {
    if (value.providers.length > maxProviders) throw new Error(t('ai.error.tooManyProviders'));
    const ids = new Set();
    const providers = value.providers.map(item => {
      const id = typeof item?.id === 'string' && item.id && item.id.length <= 80 && !ids.has(item.id) ? item.id : randomUUID();
      ids.add(id);
      return normalizeProvider(item, id);
    });
    return {
      providers,
      translation: normalizeSelection(value.translation),
      speech: normalizeSpeechSelection(value.speech),
      presetOrder: normalizePresetOrder(value.presetOrder),
    };
  }
  if (value && typeof value === 'object' && ['provider', 'protocol', 'endpoint', 'key', 'model'].some(key => key in value)) {
    const legacy = normalizeLegacyAI(value);
    const preset = presets.find(item => item.id === legacy.provider);
    const id = randomUUID();
    return {
      providers: [{
        id,
        name: preset?.name ?? t('ai.provider.custom'),
        preset: legacy.provider,
        protocol: legacy.protocol,
        endpoint: legacy.endpoint,
        key: legacy.key,
        models: [legacy.model],
        enabled: true,
      }],
      translation: { providerId: id, model: legacy.model },
      speech: null,
      presetOrder: defaultPresetOrder(),
      migrated: true,
    };
  }
  return { providers: [], translation: null, speech: null, presetOrder: defaultPresetOrder() };
}

function selectionError(state, selection) {
  const provider = state.providers.find(item => item.id === selection.providerId);
  if (!provider) return t('ai.error.translation.providerMissing');
  if (!provider.enabled) return t('ai.error.translation.providerDisabled', { provider: provider.name });
  if (!provider.models.includes(selection.model)) {
    return t('ai.error.translation.modelMissing', { provider: provider.name, model: selection.model });
  }
  return '';
}

async function requestAI(settings, system, text, maxTokens, timeout) {
  const { endpoint, key, model, protocol } = settings;
  let url = endpoint;
  const headers = { 'Content-Type': 'application/json' };
  let body = { model, stream: false, messages: [{ role: 'system', content: system }, { role: 'user', content: text }] };
  if (key) headers.Authorization = 'Bearer ' + key;
  if (protocol === 'ollama') Object.assign(body, { think: false, options: { num_predict: maxTokens } });
  if (protocol === 'anthropic') {
    delete headers.Authorization;
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    body = { model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: text }] };
  }
  if (protocol === 'gemini') {
    delete headers.Authorization;
    headers['x-goog-api-key'] = key;
    const target = new URL(endpoint);
    target.pathname = target.pathname.replace(/\/$/, '') + '/models/' + encodeURIComponent(model) + ':generateContent';
    url = target.href;
    body = { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { maxOutputTokens: maxTokens } };
  }
  try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(timeout),
      headers, body: JSON.stringify(body),
    });
    if (!response.ok) {
      const hints = { 400: 'ai.http.400', 401: 'ai.http.401', 403: 'ai.http.403', 404: 'ai.http.404', 429: 'ai.http.429' };
      return { error: t('ai.error.http', { message: hints[response.status] ? t(hints[response.status]) : t('ai.error.requestFailed'), status: response.status }) };
    }
    const data = await response.json();
    let result = data.choices?.[0]?.message?.content;
    if (protocol === 'ollama') result = data.message?.content;
    if (protocol === 'anthropic') result = data.content?.filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (protocol === 'gemini') result = data.candidates?.[0]?.content?.parts?.filter(item => !item.thought).map(item => item.text ?? '').join('\n');
    return typeof result === 'string' && result.trim() ? { result: result.trim() } : { error: t('ai.error.emptyResponse') };
  } catch (error) {
    return { error: error.name === 'TimeoutError' ? t('ai.error.timeout') : t('ai.error.requestError') };
  }
}

function parseToolArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeUsage(input, output, cached) {
  const inputTokens = Math.max(0, Math.round(Number(input) || 0));
  const outputTokens = Math.max(0, Math.round(Number(output) || 0));
  const cachedTokens = Math.max(0, Math.round(Number(cached) || 0));
  if (!inputTokens && !outputTokens && !cachedTokens) return undefined;
  const usage = { inputTokens, outputTokens };
  // 仅在缓存命中 > 0 时附带 cachedTokens；缺失 / 0 时保持原有字段形状。
  if (cachedTokens > 0) usage.cachedTokens = cachedTokens;
  return usage;
}

function firstPositive(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return Math.round(number);
  }
  return undefined;
}

// OpenAI 兼容（含 DeepSeek）：prompt_tokens_details.cached_tokens →
// usage.cached_tokens → DeepSeek 的 prompt_cache_hit_tokens。
function openaiCachedTokens(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  return firstPositive(
    usage.prompt_tokens_details?.cached_tokens,
    usage.cached_tokens,
    usage.prompt_cache_hit_tokens,
  );
}

// Anthropic：usage.input_tokens 只统计未命中缓存的输入，这里把 inputTokens 归一化为总输入
// （input_tokens + cache_read_input_tokens + cache_creation_input_tokens），
// cachedTokens 只统计缓存读取命中（cache_read_input_tokens）。
function anthropicUsage(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const pick = value => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
    return undefined;
  };
  const input = pick(raw.input_tokens);
  const read = pick(raw.cache_read_input_tokens);
  const creation = pick(raw.cache_creation_input_tokens);
  const output = pick(raw.output_tokens);
  const totalInput = input === undefined && read === undefined && creation === undefined
    ? undefined
    : (input ?? 0) + (read ?? 0) + (creation ?? 0);
  return { input: totalInput, output, cached: read };
}

function extractUsage(protocol, data) {
  if (!data || typeof data !== 'object') return undefined;
  if (protocol === 'anthropic') {
    const usage = anthropicUsage(data.usage);
    return normalizeUsage(usage.input, usage.output, usage.cached);
  }
  if (protocol === 'gemini') {
    const meta = data.usageMetadata;
    return normalizeUsage(meta?.promptTokenCount, meta?.candidatesTokenCount, meta?.cachedContentTokenCount);
  }
  if (protocol === 'ollama') return normalizeUsage(data.prompt_eval_count, data.eval_count);
  const usage = data.usage;
  return normalizeUsage(usage?.prompt_tokens, usage?.completion_tokens, openaiCachedTokens(usage));
}

function chatToolResult(protocol, data) {
  let content = '';
  let toolCalls = [];
  if (protocol === 'anthropic') {
    const blocks = Array.isArray(data.content) ? data.content : [];
    content = blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim();
    toolCalls = blocks.filter(block => block.type === 'tool_use').map(block => ({
      id: block.id || randomUUID(), name: block.name, arguments: parseToolArguments(block.input),
    }));
  } else if (protocol === 'gemini') {
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    content = parts.filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('\n').trim();
    toolCalls = parts.filter(part => part.functionCall).map(part => ({
      id: randomUUID(), name: part.functionCall.name, arguments: parseToolArguments(part.functionCall.args),
    }));
  } else if (protocol === 'ollama') {
    const message = data.message ?? {};
    content = typeof message.content === 'string' ? message.content.trim() : '';
    toolCalls = (message.tool_calls ?? []).map(call => ({
      id: randomUUID(), name: call.function?.name, arguments: parseToolArguments(call.function?.arguments),
    }));
  } else {
    const message = data.choices?.[0]?.message ?? {};
    content = typeof message.content === 'string'
      ? message.content.trim()
      : Array.isArray(message.content) ? message.content.map(part => part.text ?? '').join('').trim() : '';
    toolCalls = (message.tool_calls ?? []).map(call => ({
      id: call.id || randomUUID(), name: call.function?.name, arguments: parseToolArguments(call.function?.arguments),
    }));
  }
  toolCalls = toolCalls.filter(call => typeof call.name === 'string' && call.name);
  if (!content && !toolCalls.length) return { error: t('ai.error.emptyResponse') };
  return { content, toolCalls, usage: extractUsage(protocol, data) };
}

async function readLines(response, onLine) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line) onLine(line);
      }
    }
    buffer += decoder.decode();
    const tail = buffer.replace(/\r$/, '');
    if (tail) onLine(tail);
  } finally {
    try { reader.releaseLock(); } catch { /* 流已关闭 */ }
  }
}

async function readChatStream(response, protocol, onDelta) {
  let content = '';
  let streamError = '';
  const toolCalls = [];
  const openaiCalls = new Map();
  const anthropicBlocks = new Map();
  let usage;
  // 各协议的用量字段出现时机不同，按已拿到的值增量合并。
  // cached 仅在拿到 > 0 的值时更新，避免后续 chunk 缺省 / 0 覆盖已得到的缓存命中数。
  const mergeUsage = (input, output, cached) => {
    usage = normalizeUsage(
      input !== undefined ? input : usage?.inputTokens,
      output !== undefined ? output : usage?.outputTokens,
      Number(cached) > 0 ? cached : usage?.cachedTokens,
    );
  };
  // Anthropic 流式的 message_start / message_delta 都带 usage，合并时换算总输入并保留 cachedTokens。
  const mergeAnthropicUsage = raw => {
    const next = anthropicUsage(raw);
    if (next.input === undefined && next.output === undefined && next.cached === undefined) return;
    // message_delta 若只给 input_tokens（不含缓存字段），补上前面已得到的 cachedTokens 保持总输入口径。
    const input = next.input !== undefined
      ? next.input + (next.cached === undefined ? (usage?.cachedTokens ?? 0) : 0)
      : undefined;
    mergeUsage(input, next.output, next.cached);
  };
  const pushDelta = text => {
    if (typeof text !== 'string' || !text) return;
    content += text;
    if (typeof onDelta === 'function') {
      try { onDelta(text); } catch { /* 回调异常不影响解析 */ }
    }
  };
  await readLines(response, line => {
    let payload = line;
    if (protocol !== 'ollama') {
      if (!line.startsWith('data:')) return;
      payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
    }
    let data;
    try { data = JSON.parse(payload); } catch { return; }
    if (data?.error) {
      const message = typeof data.error === 'string' ? data.error : data.error.message || '';
      if (message) streamError = message;
      return;
    }
    if (protocol === 'anthropic') {
      if (data.type === 'message_start') {
        mergeAnthropicUsage(data.message?.usage);
      } else if (data.type === 'message_delta') {
        mergeAnthropicUsage(data.usage);
      } else if (data.type === 'content_block_start') {
        const block = data.content_block ?? {};
        if (block.type === 'text') pushDelta(block.text ?? '');
        else if (block.type === 'tool_use') {
          anthropicBlocks.set(data.index, { id: block.id || randomUUID(), name: block.name, json: '' });
        }
      } else if (data.type === 'content_block_delta') {
        const delta = data.delta ?? {};
        if (delta.type === 'text_delta') pushDelta(delta.text ?? '');
        else if (delta.type === 'input_json_delta') {
          const entry = anthropicBlocks.get(data.index);
          if (entry && typeof delta.partial_json === 'string') entry.json += delta.partial_json;
        }
      } else if (data.type === 'content_block_stop') {
        const entry = anthropicBlocks.get(data.index);
        if (entry) {
          toolCalls.push({ id: entry.id, name: entry.name, arguments: parseToolArguments(entry.json) });
          anthropicBlocks.delete(data.index);
        }
      }
      return;
    }
    if (protocol === 'gemini') {
      if (data.usageMetadata) {
        mergeUsage(data.usageMetadata.promptTokenCount, data.usageMetadata.candidatesTokenCount, data.usageMetadata.cachedContentTokenCount);
      }
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      for (const part of parts) {
        if (part.thought) continue;
        if (typeof part.text === 'string') pushDelta(part.text);
        else if (part.functionCall) {
          toolCalls.push({ id: randomUUID(), name: part.functionCall.name, arguments: parseToolArguments(part.functionCall.args) });
        }
      }
      return;
    }
    if (protocol === 'ollama') {
      if (data.prompt_eval_count !== undefined || data.eval_count !== undefined) {
        mergeUsage(data.prompt_eval_count, data.eval_count);
      }
      const message = data.message ?? {};
      if (typeof message.content === 'string') pushDelta(message.content);
      for (const call of message.tool_calls ?? []) {
        toolCalls.push({ id: randomUUID(), name: call.function?.name, arguments: parseToolArguments(call.function?.arguments) });
      }
      return;
    }
    if (data.usage) mergeUsage(data.usage.prompt_tokens, data.usage.completion_tokens, openaiCachedTokens(data.usage));
    const delta = data.choices?.[0]?.delta ?? {};
    if (typeof delta.content === 'string') pushDelta(delta.content);
    else if (Array.isArray(delta.content)) {
      for (const part of delta.content) if (typeof part?.text === 'string') pushDelta(part.text);
    }
    for (const call of delta.tool_calls ?? []) {
      const index = typeof call.index === 'number' ? call.index : openaiCalls.size;
      let entry = openaiCalls.get(index);
      if (!entry) {
        entry = { id: call.id || randomUUID(), name: '', args: '' };
        openaiCalls.set(index, entry);
      }
      if (call.id) entry.id = call.id;
      if (typeof call.function?.name === 'string') entry.name += call.function.name;
      if (typeof call.function?.arguments === 'string') entry.args += call.function.arguments;
    }
  });
  for (const entry of openaiCalls.values()) {
    toolCalls.push({ id: entry.id, name: entry.name, arguments: parseToolArguments(entry.args) });
  }
  if (streamError) return { error: streamError };
  const validCalls = toolCalls.filter(call => typeof call.name === 'string' && call.name);
  if (!content.trim() && !validCalls.length) return { error: t('ai.error.emptyResponse') };
  return { content: content.trim(), toolCalls: validCalls, usage };
}

// S10：模型出站唯一出口钩子（request.beforeSend）。在按协议组装 body 之前调用，
// 入参为 provider-neutral 请求视图 { system, messages, tools }（浅拷贝），调用方可拦截/改写/拒绝：
//   - 返回 { payload: { system, messages, tools } } → 使用新视图继续组装与发送；
//   - 返回 { error: string } → 直接返回该错误，不发任何网络请求；
//   - 返回 undefined / null → 使用原视图；
//   - 抛错 → 返回 ai.error.requestError（AbortError → agent.error.cancelled）；
//   - 调用前/调用中 signal 中止 → 返回 agent.error.cancelled；钩子最长 90s（与请求超时一致）。
function normalizeBeforeSendView(value, fallback) {
  if (!value || typeof value !== 'object') return fallback;
  return {
    system: typeof value.system === 'string' ? value.system : '',
    messages: Array.isArray(value.messages) ? value.messages : [],
    tools: Array.isArray(value.tools) ? value.tools : [],
  };
}

function runBeforeSend(beforeSend, view, signal) {
  const cancelled = { error: t('agent.error.cancelled') };
  if (signal?.aborted) return Promise.resolve(cancelled);
  return new Promise(resolve => {
    let settled = false;
    let timer = null;
    const onAbort = () => finish(cancelled);
    const onTimeout = () => finish({ error: t('ai.error.timeout') });
    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(onTimeout, 90000);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve()
      .then(() => beforeSend(view))
      .then(outcome => {
        if (signal?.aborted) return finish(cancelled);
        if (!outcome || typeof outcome !== 'object') return finish({ payload: view });
        if (outcome.error !== undefined && outcome.error !== null) {
          return finish({ error: typeof outcome.error === 'string' && outcome.error ? outcome.error : t('ai.error.requestError') });
        }
        if (outcome.payload && typeof outcome.payload === 'object') {
          return finish({ payload: normalizeBeforeSendView(outcome.payload, view) });
        }
        return finish({ payload: view });
      }, error => {
        if (error?.name === 'AbortError' || signal?.aborted) return finish(cancelled);
        if (error?.name === 'TimeoutError') return finish({ error: t('ai.error.timeout') });
        return finish({ error: t('ai.error.requestError') });
      });
  });
}

async function chatAI(settings, request, signal, onDelta) {
  const { endpoint, key, model, protocol } = settings;
  const streaming = typeof onDelta === 'function';
  let system = typeof request?.system === 'string' ? request.system : '';
  let messages = Array.isArray(request?.messages) ? request.messages : [];
  let tools = Array.isArray(request?.tools) ? request.tools : [];
  // C3：调用方可选传入稳定前缀标记（仅 Anthropic 使用，不进入 beforeSend 视图与任何请求体）。
  const systemCachePrefix = typeof request?.systemCachePrefix === 'string' ? request.systemCachePrefix : '';
  if (typeof request?.beforeSend === 'function') {
    const hook = await runBeforeSend(request.beforeSend, { system, messages, tools }, signal);
    if (hook.error !== undefined) return { error: hook.error };
    system = hook.payload.system;
    messages = hook.payload.messages;
    tools = hook.payload.tools;
  }
  let url = endpoint;
  const headers = { 'Content-Type': 'application/json' };
  let body;
  const openaiMessages = () => {
    const list = [];
    if (system) list.push({ role: 'system', content: system });
    for (const message of messages) {
      if (message.role === 'tool') {
        list.push({ role: 'tool', tool_call_id: message.toolCallId, content: String(message.content ?? '') });
      } else if (message.role === 'assistant') {
        const item = { role: 'assistant', content: message.content || '' };
        if (message.toolCalls?.length) {
          item.tool_calls = message.toolCalls.map(call => ({
            id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
          }));
        }
        list.push(item);
      } else {
        list.push({ role: 'user', content: openaiUserContent(message.content) });
      }
    }
    return list;
  };
  const openaiTools = () => tools.map(tool => ({
    type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));

  if (protocol === 'anthropic') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    const list = [];
    for (const message of messages) {
      if (message.role === 'tool') {
        const block = { type: 'tool_result', tool_use_id: message.toolCallId, content: String(message.content ?? '') };
        const last = list.at(-1);
        if (last && last.role === 'user' && Array.isArray(last.content) && last.toolResults) last.content.push(block);
        else list.push({ role: 'user', content: [block], toolResults: true });
      } else if (message.role === 'assistant') {
        const content = [];
        if (message.content) content.push({ type: 'text', text: message.content });
        for (const call of message.toolCalls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} });
        if (content.length) list.push({ role: 'assistant', content });
      } else {
        list.push({ role: 'user', content: anthropicUserContent(message.content) });
      }
    }
    for (const item of list) delete item.toolResults;
    body = { model, max_tokens: 4096, messages: list };
    // C3 Prompt 缓存：Anthropic 显式缓存标记（最多 4 个断点）——system 作为文本块数组，
    // 工具列表最后一个工具打标，二者共同覆盖稳定前缀（工具 schema → system）。
    // 若调用方给出 systemCachePrefix 且 system 以它开头并还有动态尾部，
    // 只在稳定前缀块上打断点，动态尾部单独成块不标记，避免每轮动态内容使前缀缓存失效。
    if (system) {
      const prefix = systemCachePrefix && system.startsWith(systemCachePrefix) && systemCachePrefix.length < system.length
        ? systemCachePrefix
        : '';
      body.system = prefix
        ? [
          { type: 'text', text: prefix, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: system.slice(prefix.length) },
        ]
        : [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    }
    if (streaming) body.stream = true;
    if (tools.length) {
      const anthropicTools = tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
      anthropicTools[anthropicTools.length - 1].cache_control = { type: 'ephemeral' };
      body.tools = anthropicTools;
    }
  } else if (protocol === 'gemini') {
    delete headers.Authorization;
    headers['x-goog-api-key'] = key;
    const contents = [];
    for (const message of messages) {
      if (message.role === 'tool') {
        const part = { functionResponse: { name: message.name, response: { content: String(message.content ?? '') } } };
        const last = contents.at(-1);
        if (last && last.role === 'user' && last.toolResult) last.parts.push(part);
        else contents.push({ role: 'user', parts: [part], toolResult: true });
      } else if (message.role === 'assistant') {
        const parts = [];
        if (message.content) parts.push({ text: message.content });
        for (const call of message.toolCalls ?? []) parts.push({ functionCall: { name: call.name, args: call.arguments ?? {} } });
        if (parts.length) contents.push({ role: 'model', parts });
      } else {
        contents.push({ role: 'user', parts: geminiUserParts(message.content) });
      }
    }
    for (const item of contents) delete item.toolResult;
    const target = new URL(endpoint);
    target.pathname = target.pathname.replace(/\/$/, '') + '/models/' + encodeURIComponent(model) + (streaming ? ':streamGenerateContent' : ':generateContent');
    if (streaming) target.searchParams.set('alt', 'sse');
    url = target.href;
    body = { contents, generationConfig: { maxOutputTokens: 4096 } };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (tools.length) {
      body.tools = [{
        functionDeclarations: tools.map(tool => {
          const declaration = { name: tool.name, description: tool.description };
          // Gemini 不接受空的 OBJECT schema，无参数工具直接省略 parameters。
          if (tool.parameters && Object.keys(tool.parameters.properties ?? {}).length) declaration.parameters = tool.parameters;
          return declaration;
        }),
      }];
    }
  } else if (protocol === 'ollama') {
    const list = [];
    if (system) list.push({ role: 'system', content: system });
    for (const message of messages) {
      if (message.role === 'tool') {
        list.push({ role: 'tool', content: String(message.content ?? ''), tool_name: message.name });
      } else if (message.role === 'assistant') {
        const item = { role: 'assistant', content: message.content || '' };
        if (message.toolCalls?.length) {
          item.tool_calls = message.toolCalls.map(call => ({ function: { name: call.name, arguments: call.arguments ?? {} } }));
        }
        list.push(item);
      } else {
        list.push(ollamaUserMessage(message.content));
      }
    }
    body = { model, stream: streaming, messages: list, options: { num_predict: 4096 } };
    if (tools.length) body.tools = openaiTools();
  } else {
    if (key) headers.Authorization = 'Bearer ' + key;
    body = { model, stream: streaming, messages: openaiMessages() };
    // OpenAI 兼容接口需显式开启才会在流式末尾返回用量统计。
    if (streaming) body.stream_options = { include_usage: true };
    if (tools.length) {
      body.tools = openaiTools();
      body.tool_choice = 'auto';
    }
  }

  try {
    const timeout = AbortSignal.timeout(90000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    if (streaming && protocol !== 'ollama') headers.Accept = 'text/event-stream';
    const send = () => fetch(url, {
      method: 'POST', redirect: 'error', credentials: 'omit', signal: combined,
      headers, body: JSON.stringify(body),
    });
    let response = await send();
    // 少数兼容网关不认识 stream_options，去掉后重试一次以保持兼容。
    if (!response.ok && response.status === 400 && body.stream_options) {
      delete body.stream_options;
      response = await send();
    }
    if (!response.ok) {
      const hints = { 400: 'ai.http.400', 401: 'ai.http.401', 403: 'ai.http.403', 404: 'ai.http.404', 429: 'ai.http.429' };
      return { error: t('ai.error.http', { message: hints[response.status] ? t(hints[response.status]) : t('ai.error.requestFailed'), status: response.status }) };
    }
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    // 部分兼容网关会忽略 stream 参数直接返回 JSON，此时按非流式结果解析。
    if (streaming && response.body && !contentType.includes('application/json')) {
      return await readChatStream(response, protocol, onDelta);
    }
    return chatToolResult(protocol, await response.json());
  } catch (error) {
    if (error.name === 'TimeoutError') return { error: t('ai.error.timeout') };
    if (error.name === 'AbortError') return { error: t('agent.error.cancelled') };
    return { error: t('ai.error.requestError') };
  }
}

/**
 * 按给定 id 顺序重排提供商列表（纯函数，供拖动排序使用）。
 * ids 必须恰好是现有 providers id 的一个排列，否则抛错且不产生部分排序。
 * @param {Array<{id: string}>} providers
 * @param {string[]} ids
 * @returns {Array<{id: string}>}
 */
function reorderProvidersById(providers, ids) {
  if (!Array.isArray(ids) || ids.length !== providers.length) {
    throw new Error(t('ai.error.invalidProviderAction'));
  }
  const byId = new Map(providers.map(item => [item.id, item]));
  const seen = new Set();
  const ordered = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id || seen.has(id)) throw new Error(t('ai.error.invalidProviderAction'));
    const provider = byId.get(id);
    if (!provider) throw new Error(t('ai.error.providerRemoved'));
    seen.add(id);
    ordered.push(provider);
  }
  return ordered;
}

/**
 * 校验未配置预设的新顺序（纯函数，供拖动排序使用）。
 * ids 必须恰好是全部非自定义预设 id 的一个排列，否则抛错。
 * @param {string[]} ids
 * @returns {string[]}
 */
function reorderPresetsById(ids) {
  if (!Array.isArray(ids) || ids.length !== presetOrderIds.length) {
    throw new Error(t('ai.error.invalidProviderAction'));
  }
  const known = new Set(presetOrderIds);
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !known.has(id) || seen.has(id)) throw new Error(t('ai.error.invalidProviderAction'));
    seen.add(id);
  }
  return [...ids];
}

async function openAI(file, legacyFile) {
  const store = await openEncryptedSettings(file, normalizeStore);
  const initial = store.read();
  if (initial?.migrated) {
    await store.save({ providers: initial.providers, translation: initial.translation });
  } else if (!initial) {
    const legacy = await openEncryptedSettings(legacyFile, value => value);
    const previous = legacy.read();
    if (previous?.endpoint) {
      try {
        const preset = presets.find(item => item.endpoint === previous.endpoint);
        const protocol = protocols.includes(previous.protocol)
          ? previous.protocol
          : new URL(previous.endpoint).pathname === '/api/chat' ? 'ollama' : 'openai';
        const migrated = normalizeStore({
          provider: preset?.id ?? 'custom',
          protocol,
          endpoint: previous.endpoint,
          key: typeof previous.key === 'string' ? previous.key : '',
          model: typeof previous.model === 'string' ? previous.model : '',
        });
        if (migrated.providers.length) await store.save({ providers: migrated.providers, translation: migrated.translation });
      } catch {
        // 旧版遗留配置无效时忽略，保持空配置状态。
      }
    }
  }

  const raw = () => store.read() ?? { providers: [], translation: null, speech: null, presetOrder: defaultPresetOrder() };
  const publicState = value => ({
    providers: value.providers.map(provider => ({ ...provider, models: [...provider.models] })),
    translation: value.translation ? { ...value.translation } : null,
    speech: value.speech ? { ...value.speech } : null,
    presetOrder: normalizePresetOrder(value.presetOrder),
  });
  let queue = Promise.resolve();
  function mutate(apply) {
    const run = queue.then(async () => {
      const current = raw();
      const draft = {
        providers: current.providers.map(provider => ({ ...provider, models: [...provider.models] })),
        translation: current.translation ? { ...current.translation } : null,
        speech: current.speech ? { ...current.speech } : null,
        presetOrder: normalizePresetOrder(current.presetOrder),
      };
      const next = await apply(draft);
      await store.save(next);
      return publicState(raw());
    });
    queue = run.catch(() => {});
    return run;
  }

  return {
    read: () => publicState(raw()),
    save(value) {
      if (value && typeof value === 'object' && Array.isArray(value.providers)) {
        const next = normalizeStore(value);
        return mutate(() => ({ providers: next.providers, translation: next.translation, speech: next.speech, presetOrder: next.presetOrder }));
      }
      const legacy = normalizeLegacyAI(value);
      return mutate(state => {
        const preset = presets.find(item => item.id === legacy.provider);
        let provider = state.providers.find(item => item.preset === legacy.provider && item.endpoint === legacy.endpoint);
        if (!provider) {
          if (state.providers.length >= maxProviders) throw new Error(t('ai.error.providerLimit'));
          provider = {
            id: randomUUID(),
            name: preset?.name ?? t('ai.provider.custom'),
            preset: legacy.provider,
            protocol: legacy.protocol,
            endpoint: legacy.endpoint,
            key: legacy.key,
            models: [legacy.model],
            enabled: true,
          };
          state.providers.push(provider);
        } else {
          provider.protocol = legacy.protocol;
          provider.key = legacy.key;
          provider.enabled = true;
          if (!provider.models.includes(legacy.model)) provider.models.push(legacy.model);
        }
        state.translation = { providerId: provider.id, model: legacy.model };
        return state;
      });
    },
    saveProvider(value) {
      const input = value ?? {};
      const id = typeof input.id === 'string' && input.id ? input.id : '';
      return mutate(state => {
        if (id) {
          const index = state.providers.findIndex(item => item.id === id);
          if (index < 0) throw new Error(t('ai.error.providerNotFound'));
          state.providers[index] = normalizeProvider(input, id);
        } else {
          if (state.providers.length >= maxProviders) throw new Error(t('ai.error.providerLimit'));
          state.providers.push(normalizeProvider(input, randomUUID()));
        }
        return state;
      });
    },
    setProviderEnabled(value) {
      const { id, enabled } = value ?? {};
      if (typeof id !== 'string' || !id || typeof enabled !== 'boolean') throw new Error(t('ai.error.invalidProviderAction'));
      return mutate(state => {
        const provider = state.providers.find(item => item.id === id);
        if (!provider) throw new Error(t('ai.error.providerRemoved'));
        provider.enabled = enabled;
        return state;
      });
    },
    removeProvider(value) {
      const id = value?.id;
      if (typeof id !== 'string' || !id) throw new Error(t('ai.error.invalidProviderAction'));
      return mutate(state => {
        const index = state.providers.findIndex(item => item.id === id);
        if (index < 0) throw new Error(t('ai.error.providerRemoved'));
        state.providers.splice(index, 1);
        return state;
      });
    },
    reorderProviders(value) {
      const ids = value?.ids;
      if (!Array.isArray(ids)) throw new Error(t('ai.error.invalidProviderAction'));
      return mutate(state => {
        state.providers = reorderProvidersById(state.providers, ids);
        return state;
      });
    },
    reorderPresets(value) {
      const ids = value?.ids;
      if (!Array.isArray(ids)) throw new Error(t('ai.error.invalidProviderAction'));
      return mutate(state => {
        state.presetOrder = reorderPresetsById(ids);
        return state;
      });
    },
    setTranslation(value) {
      const selection = value ? normalizeSelection(value) : null;
      return mutate(state => {
        if (selection) {
          const error = selectionError(state, selection);
          if (error) throw new Error(error);
        }
        state.translation = selection;
        return state;
      });
    },
    setSpeech(value) {
      const selection = normalizeSpeechSelection(value);
      return mutate(state => {
        if (selection) {
          const error = speechSelectionError(state, selection);
          if (error) throw new Error(error);
        }
        state.speech = selection;
        return state;
      });
    },
    speechStatus() {
      const state = raw();
      const selection = state.speech;
      if (!selection) return { configured: false, error: t('ai.error.noSpeechModel') };
      const error = speechSelectionError(state, selection);
      if (error) return { configured: false, error };
      const provider = state.providers.find(item => item.id === selection.providerId);
      return { configured: true, providerName: provider?.name ?? '', model: selection.model };
    },
    async transcribe(payload) {
      const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const state = raw();
      const selection = state.speech;
      if (!selection) return { error: t('ai.error.noSpeechModel') };
      const error = speechSelectionError(state, selection);
      if (error) return { error };
      const audio = validateAudioPayload(input);
      if (audio.error) return { error: audio.error };
      const provider = state.providers.find(item => item.id === selection.providerId);
      return transcribeAudio({
        provider,
        model: selection.model,
        audio: audio.audio,
        mime: audio.mime,
        filename: audio.filename,
        language: input.language,
        signal: input.signal,
      });
    },
    async test(value) {
      const input = value ?? {};
      let settings;
      if (Array.isArray(input.models)) {
        const connection = validateConnection({
          protocol: input.protocol,
          endpoint: input.endpoint,
          key: typeof input.key === 'string' ? input.key : '',
        });
        settings = { ...connection, model: normalizeModels(input.models)[0] };
      } else {
        settings = normalizeLegacyAI(input);
      }
      return requestAI(settings, 'Reply briefly.', 'Reply with OK.', 256, 15000);
    },
    async generate(system, text) {
      const state = raw();
      const provider = state.providers.find(item => item.enabled && item.models.length);
      if (!provider) {
        return {
          error: state.providers.length
            ? t('ai.error.noEnabledProvider')
            : t('ai.error.noProvider'),
        };
      }
      return requestAI({ ...provider, model: provider.models[0] }, system, text, 8192, 29000);
    },
    async translate(system, text) {
      const state = raw();
      if (!state.translation) return { error: t('ai.error.noTranslationModel') };
      const error = selectionError(state, state.translation);
      if (error) return { error };
      const provider = state.providers.find(item => item.id === state.translation.providerId);
      return requestAI({ ...provider, model: state.translation.model }, system, text, 8192, 29000);
    },
    async chat(selection, request, signal, onDelta) {
      const state = raw();
      const provider = state.providers.find(item => item.id === selection?.providerId);
      if (!provider) return { error: t('ai.error.noProvider') };
      if (!provider.enabled || !provider.models.includes(selection.model)) {
        return { error: t('ai.error.noEnabledProvider') };
      }
      return chatAI({ ...provider, model: selection.model }, request, signal, onDelta);
    },
  };
}

module.exports = { openAI, chatAI, supportsVision, reorderProvidersById, reorderPresetsById };
