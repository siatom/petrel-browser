'use strict';

// 燕灵语音输入：语音转写纯逻辑模块（零 Electron 依赖，可在 Node 单测中直接驱动）。
// - 配置校验：normalizeSpeechSelection / speechSelectionError（与 AI 设置存储解耦，便于复用）；
// - 请求构造：transcriptionEndpoint 将 OpenAI 兼容的 /chat/completions 地址推导为 /audio/transcriptions；
// - 音频校验：validateAudioPayload 限制大小与类型（录音只在内存中流转，不落盘）；
// - 转写调用：transcribeAudio 以 multipart/form-data 发送，错误映射复用 ai.error.* 文案。
// i18n 依赖首次使用时懒加载，避免 require('speech.js') 时连带解析语言包。

let i18nModule = null;
function t(key, vars) {
  if (!i18nModule) i18nModule = require('./i18n');
  return i18nModule.t(key, vars);
}

// 与 OpenAI Whisper 接口上限一致（25 MiB）；渲染端录音上限 120s，正常远小于该值。
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_PROVIDER_ID_LENGTH = 80;
const MAX_MODEL_LENGTH = 256;
const DEFAULT_TIMEOUT_MS = 45000;
const AUDIO_MIME_PATTERN = /^(audio\/[a-z0-9.+-]+|video\/webm)$/i;
const LANGUAGE_PATTERN = /^[a-z]{2}$/;

const EXTENSION_BY_MIME = {
  'audio/webm': 'webm',
  'video/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

// 宽松归一化语音识别模型选择：缺失/非对象返回 null，字段不合法时抛错（由调用方转成用户可读错误）。
function normalizeSpeechSelection(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(t('ai.error.invalidSpeechModel'));
  const providerId = typeof value.providerId === 'string' ? value.providerId.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (!providerId || providerId.length > MAX_PROVIDER_ID_LENGTH || !model || model.length > MAX_MODEL_LENGTH || /[\r\n]/.test(model)) {
    throw new Error(t('ai.error.invalidSpeechModel'));
  }
  return { providerId, model };
}

// 校验语音识别选择是否可解析到可用提供商：仅 OpenAI 兼容协议支持 /audio/transcriptions。
function speechSelectionError(state, selection) {
  const providers = Array.isArray(state?.providers) ? state.providers : [];
  const provider = providers.find(item => item.id === selection?.providerId);
  if (!provider) return t('ai.error.speech.providerMissing');
  if (!provider.enabled) return t('ai.error.speech.providerDisabled', { provider: provider.name });
  if (provider.protocol !== 'openai') return t('ai.error.speech.unsupported', { provider: provider.name });
  return '';
}

// 由提供商现有的对话接口地址推导语音转写地址：
// https://host/v1/chat/completions → https://host/v1/audio/transcriptions；
// 其它（如自定义基础地址 /v1）则在其后追加 /audio/transcriptions。
function transcriptionEndpoint(endpoint) {
  let url;
  try {
    url = new URL(String(endpoint ?? ''));
  } catch {
    throw new Error(t('ai.error.invalidEndpoint'));
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(t('ai.error.invalidEndpoint'));
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = /\/chat\/completions$/i.test(path)
    ? path.replace(/\/chat\/completions$/i, '/audio/transcriptions')
    : path + '/audio/transcriptions';
  return url.href;
}

function normalizeAudioMime(value) {
  const raw = typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '';
  return AUDIO_MIME_PATTERN.test(raw) ? raw : '';
}

function audioExtension(mime) {
  if (EXTENSION_BY_MIME[mime]) return EXTENSION_BY_MIME[mime];
  const subtype = mime.split('/')[1] || '';
  const safe = subtype.replace(/[^a-z0-9]/g, '');
  return safe || 'webm';
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

// 校验并归一化渲染端上传的音频：{ audio, mime } → { audio: Buffer, mime, filename } 或 { error }。
function validateAudioPayload(payload) {
  const input = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const audio = toBuffer(input.audio);
  const mime = normalizeAudioMime(input.mime);
  if (!audio) return { error: t('ai.error.speech.invalidAudio') };
  if (!audio.length) return { error: t('ai.error.speech.audioEmpty') };
  if (audio.length > MAX_AUDIO_BYTES) return { error: t('ai.error.speech.audioTooLarge') };
  if (!mime) return { error: t('ai.error.speech.invalidAudio') };
  return { audio, mime, filename: 'speech.' + audioExtension(mime) };
}

function normalizeSpeechLanguage(value) {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return LANGUAGE_PATTERN.test(code) ? code : '';
}

function httpHint(status) {
  const hints = { 400: 'ai.http.400', 401: 'ai.http.401', 403: 'ai.http.403', 404: 'ai.http.404', 429: 'ai.http.429' };
  return t('ai.error.http', {
    message: hints[status] ? t(hints[status]) : t('ai.error.requestFailed'),
    status,
  });
}

function requestSignal(timeout, signal) {
  const timeoutSignal = AbortSignal.timeout(timeout);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeoutSignal]);
  return timeoutSignal;
}

// 调用 OpenAI 兼容语音转写接口：成功返回 { text }，失败返回 { error }。
async function transcribeAudio(options) {
  const input = options && typeof options === 'object' ? options : {};
  const provider = input.provider ?? {};
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!model) return { error: t('ai.error.invalidSpeechModel') };
  const audio = toBuffer(input.audio);
  const mime = normalizeAudioMime(input.mime);
  if (!audio) return { error: t('ai.error.speech.invalidAudio') };
  if (!audio.length) return { error: t('ai.error.speech.audioEmpty') };
  if (audio.length > MAX_AUDIO_BYTES) return { error: t('ai.error.speech.audioTooLarge') };
  if (!mime) return { error: t('ai.error.speech.invalidAudio') };
  let url;
  try {
    url = transcriptionEndpoint(provider.endpoint);
  } catch (error) {
    return { error: error.message };
  }
  const filename = typeof input.filename === 'string' && input.filename
    ? input.filename
    : 'speech.' + audioExtension(mime);
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mime }), filename);
  form.append('model', model);
  form.append('response_format', 'json');
  const language = normalizeSpeechLanguage(input.language);
  if (language) form.append('language', language);
  const headers = {};
  if (typeof provider.key === 'string' && provider.key) headers.Authorization = 'Bearer ' + provider.key;
  const timeout = Number.isFinite(input.timeout) && input.timeout > 0 ? input.timeout : DEFAULT_TIMEOUT_MS;
  const fetchImpl = typeof input.fetchImpl === 'function' ? input.fetchImpl : globalThis.fetch;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers,
      body: form,
      signal: requestSignal(timeout, input.signal),
    });
    if (!response.ok) return { error: httpHint(response.status) };
    let data;
    try {
      data = await response.json();
    } catch {
      return { error: t('ai.error.emptyResponse') };
    }
    const text = typeof data?.text === 'string' ? data.text.trim() : '';
    if (!text) return { error: t('ai.error.speechEmpty') };
    return { text };
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return { error: t('ai.error.timeout') };
    return { error: t('ai.error.requestError') };
  }
}

module.exports = {
  MAX_AUDIO_BYTES,
  DEFAULT_TIMEOUT_MS,
  normalizeSpeechSelection,
  speechSelectionError,
  transcriptionEndpoint,
  validateAudioPayload,
  normalizeSpeechLanguage,
  transcribeAudio,
};
