'use strict';

// 燕灵语音输入主进程模块单测（src/main/speech.js）：
// 1) 语音识别模型选择归一化与可用性校验；
// 2) 转写地址推导（/chat/completions → /audio/transcriptions）；
// 3) 音频载荷校验（大小、类型、文件名后缀）；
// 4) transcribeAudio：multipart 请求结构、鉴权头、成功解析与错误映射（HTTP / 超时 / 中止 / 空文本）。

const assert = require('node:assert');
const {
  MAX_AUDIO_BYTES,
  normalizeSpeechSelection,
  speechSelectionError,
  transcriptionEndpoint,
  validateAudioPayload,
  normalizeSpeechLanguage,
  transcribeAudio,
} = require('../src/main/speech');
const { t } = require('../src/main/i18n');

// 1) normalizeSpeechSelection
assert.strictEqual(normalizeSpeechSelection(null), null);
assert.strictEqual(normalizeSpeechSelection(undefined), null);
assert.deepStrictEqual(normalizeSpeechSelection({ providerId: ' p1 ', model: ' whisper-1 ' }), { providerId: 'p1', model: 'whisper-1' });
for (const invalid of [true, 'p1', [], {}, { providerId: '', model: 'whisper-1' }, { providerId: 'p1', model: '' }, { providerId: 'p1', model: 'a\nb' }, { providerId: 'x'.repeat(81), model: 'm' }, { providerId: 'p1', model: 'm'.repeat(257) }]) {
  assert.throws(
    () => normalizeSpeechSelection(invalid),
    error => error instanceof Error && error.message === t('ai.error.invalidSpeechModel'),
    '非法语音模型选择应抛错：' + JSON.stringify(invalid)
  );
}

// 2) speechSelectionError
const state = {
  providers: [
    { id: 'ok', name: 'OpenAI', protocol: 'openai', enabled: true },
    { id: 'off', name: '停用商', protocol: 'openai', enabled: false },
    { id: 'claude', name: 'Claude', protocol: 'anthropic', enabled: true },
  ],
};
assert.strictEqual(speechSelectionError(state, { providerId: 'ok', model: 'whisper-1' }), '');
assert.strictEqual(speechSelectionError(state, { providerId: 'gone', model: 'whisper-1' }), t('ai.error.speech.providerMissing'));
assert.strictEqual(speechSelectionError(state, { providerId: 'off', model: 'whisper-1' }), t('ai.error.speech.providerDisabled', { provider: '停用商' }));
assert.strictEqual(speechSelectionError(state, { providerId: 'claude', model: 'whisper-1' }), t('ai.error.speech.unsupported', { provider: 'Claude' }));

// 3) transcriptionEndpoint
assert.strictEqual(
  transcriptionEndpoint('https://api.openai.com/v1/chat/completions'),
  'https://api.openai.com/v1/audio/transcriptions'
);
assert.strictEqual(
  transcriptionEndpoint('https://api.openai.com/v1/chat/completions/'),
  'https://api.openai.com/v1/audio/transcriptions'
);
assert.strictEqual(
  transcriptionEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'),
  'https://dashscope.aliyuncs.com/compatible-mode/v1/audio/transcriptions'
);
assert.strictEqual(
  transcriptionEndpoint('http://localhost:8000/v1'),
  'http://localhost:8000/v1/audio/transcriptions'
);
assert.throws(() => transcriptionEndpoint('not a url'), /API/);
assert.throws(() => transcriptionEndpoint('ftp://example.com/v1'), /API/);

// 4) validateAudioPayload
const audioBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const valid = validateAudioPayload({ audio: audioBytes, mime: 'audio/webm;codecs=opus' });
assert.strictEqual(valid.error, undefined);
assert.strictEqual(valid.mime, 'audio/webm');
assert.strictEqual(valid.filename, 'speech.webm');
assert.ok(Buffer.isBuffer(valid.audio));
assert.strictEqual(valid.audio.length, 8);
assert.strictEqual(validateAudioPayload({ audio: audioBytes.buffer, mime: 'audio/mp4' }).filename, 'speech.mp4');
assert.strictEqual(validateAudioPayload({ audio: Buffer.from(audioBytes), mime: 'audio/mpeg' }).filename, 'speech.mp3');
assert.strictEqual(validateAudioPayload({ audio: audioBytes, mime: 'audio/ogg; codecs=opus' }).filename, 'speech.ogg');
assert.strictEqual(validateAudioPayload({ audio: audioBytes, mime: 'audio/wav' }).filename, 'speech.wav');
assert.strictEqual(validateAudioPayload({ audio: audioBytes, mime: 'audio/x-custom' }).filename, 'speech.xcustom');
assert.strictEqual(validateAudioPayload({ audio: audioBytes, mime: 'video/webm' }).filename, 'speech.webm');
assert.strictEqual(validateAudioPayload({ audio: new Uint8Array(0), mime: 'audio/webm' }).error, t('ai.error.speech.audioEmpty'));
assert.strictEqual(validateAudioPayload({ audio: 'not-bytes', mime: 'audio/webm' }).error, t('ai.error.speech.invalidAudio'));
assert.strictEqual(validateAudioPayload({ audio: audioBytes, mime: 'text/plain' }).error, t('ai.error.speech.invalidAudio'));
assert.strictEqual(validateAudioPayload({ audio: audioBytes, mime: 'video/mp4' }).error, t('ai.error.speech.invalidAudio'));
assert.strictEqual(validateAudioPayload(null).error, t('ai.error.speech.invalidAudio'));
const huge = Buffer.alloc(MAX_AUDIO_BYTES + 1);
assert.strictEqual(validateAudioPayload({ audio: huge, mime: 'audio/webm' }).error, t('ai.error.speech.audioTooLarge'));

// 5) normalizeSpeechLanguage
assert.strictEqual(normalizeSpeechLanguage('ZH'), 'zh');
assert.strictEqual(normalizeSpeechLanguage(' en '), 'en');
assert.strictEqual(normalizeSpeechLanguage('chinese'), '');
assert.strictEqual(normalizeSpeechLanguage(42), '');

// 6) transcribeAudio
async function run() {
  const provider = { endpoint: 'https://api.example.com/v1/chat/completions', key: 'secret-key' };
  const calls = [];
  const okFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ text: '  你好燕灵  ' }) };
  };
  const result = await transcribeAudio({ provider, model: 'whisper-1', audio: Buffer.from(audioBytes), mime: 'audio/webm;codecs=opus', language: 'zh', fetchImpl: okFetch });
  assert.deepStrictEqual(result, { text: '你好燕灵' });
  assert.strictEqual(calls.length, 1);
  const call = calls[0];
  assert.strictEqual(call.url, 'https://api.example.com/v1/audio/transcriptions');
  assert.strictEqual(call.init.method, 'POST');
  assert.strictEqual(call.init.redirect, 'error');
  assert.strictEqual(call.init.credentials, 'omit');
  assert.strictEqual(call.init.headers.Authorization, 'Bearer secret-key');
  assert.ok(call.init.body instanceof FormData, '请求体应为 FormData');
  assert.strictEqual(call.init.body.get('model'), 'whisper-1');
  assert.strictEqual(call.init.body.get('response_format'), 'json');
  assert.strictEqual(call.init.body.get('language'), 'zh');
  const file = call.init.body.get('file');
  assert.strictEqual(file.name, 'speech.webm');
  assert.strictEqual(file.type, 'audio/webm');
  assert.strictEqual(file.size, audioBytes.length);
  assert.ok(call.init.signal instanceof AbortSignal, '应携带超时中止信号');

  // 无 Key 时不发送 Authorization；非法语言不附带 language 字段
  const calls2 = [];
  await transcribeAudio({
    provider: { endpoint: 'http://localhost:8000/v1', key: '' },
    model: 'whisper-1',
    audio: audioBytes,
    mime: 'audio/webm',
    language: 'invalid',
    fetchImpl: async (url, init) => {
      calls2.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ text: 'ok' }) };
    },
  });
  assert.strictEqual(calls2[0].url, 'http://localhost:8000/v1/audio/transcriptions');
  assert.strictEqual(calls2[0].init.headers.Authorization, undefined);
  assert.strictEqual(calls2[0].init.body.get('language'), null);

  // HTTP 错误映射
  const httpError = await transcribeAudio({
    provider, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm',
    fetchImpl: async () => ({ ok: false, status: 401 }),
  });
  assert.strictEqual(httpError.error, t('ai.error.http', { message: t('ai.http.401'), status: 401 }));
  const notFound = await transcribeAudio({
    provider, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm',
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.strictEqual(notFound.error, t('ai.error.http', { message: t('ai.http.404'), status: 404 }));

  // 空文本 / 非 JSON 响应
  const empty = await transcribeAudio({
    provider, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ text: '   ' }) }),
  });
  assert.strictEqual(empty.error, t('ai.error.speechEmpty'));
  const badJson = await transcribeAudio({
    provider, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } }),
  });
  assert.strictEqual(badJson.error, t('ai.error.emptyResponse'));

  // 超时 / 中止 / 网络错误
  const timeout = await transcribeAudio({
    provider, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm',
    fetchImpl: async () => { const error = new Error('timeout'); error.name = 'TimeoutError'; throw error; },
  });
  assert.strictEqual(timeout.error, t('ai.error.timeout'));
  const aborted = await transcribeAudio({
    provider, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm',
    fetchImpl: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; },
  });
  assert.strictEqual(aborted.error, t('ai.error.timeout'));
  const network = await transcribeAudio({
    provider, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm',
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
  });
  assert.strictEqual(network.error, t('ai.error.requestError'));

  // 参数缺失与非法载荷（不发起请求）
  let called = false;
  const guard = async () => { called = true; return { ok: true, status: 200, json: async () => ({ text: 'x' }) }; };
  assert.strictEqual((await transcribeAudio({ provider, model: '', audio: audioBytes, mime: 'audio/webm', fetchImpl: guard })).error, t('ai.error.invalidSpeechModel'));
  assert.strictEqual((await transcribeAudio({ provider, model: 'whisper-1', audio: new Uint8Array(0), mime: 'audio/webm', fetchImpl: guard })).error, t('ai.error.speech.audioEmpty'));
  assert.strictEqual((await transcribeAudio({ provider, model: 'whisper-1', audio: audioBytes, mime: 'text/plain', fetchImpl: guard })).error, t('ai.error.speech.invalidAudio'));
  assert.strictEqual((await transcribeAudio({ provider: { endpoint: 'bad', key: '' }, model: 'whisper-1', audio: audioBytes, mime: 'audio/webm', fetchImpl: guard })).error, t('ai.error.invalidEndpoint'));
  assert.strictEqual(called, false, '非法参数不应发起网络请求');

  // 7) AI 设置存储集成：speech 选择与提供商配置一同持久化，transcribe 走同一套校验
  const encryptedPath = require.resolve('../src/main/encrypted-settings');
  let stored = null;
  require.cache[encryptedPath] = {
    id: encryptedPath,
    filename: encryptedPath,
    loaded: true,
    exports: {
      openEncryptedSettings: async (_file, normalize) => ({
        read: () => stored,
        save: async value => { stored = normalize(value); return stored; },
      }),
    },
  };
  const ai = await require('../src/main/ai').openAI('ai.bin', 'translation.bin');
  assert.deepStrictEqual(ai.speechStatus(), { configured: false, error: t('ai.error.noSpeechModel') });
  const savedProvider = await ai.saveProvider({
    name: 'OpenAI', protocol: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions',
    key: 'k1', models: ['gpt-4o-mini'], enabled: true,
  });
  const openaiId = savedProvider.providers[0].id;
  assert.strictEqual(savedProvider.speech, null);
  const withSpeech = await ai.setSpeech({ providerId: openaiId, model: 'whisper-1' });
  assert.deepStrictEqual(withSpeech.speech, { providerId: openaiId, model: 'whisper-1' });
  assert.deepStrictEqual(stored.speech, { providerId: openaiId, model: 'whisper-1' }, 'speech 选择应随 AI 设置一并持久化');
  assert.deepStrictEqual(ai.speechStatus(), { configured: true, providerName: 'OpenAI', model: 'whisper-1' });
  await assert.rejects(() => ai.setSpeech({ providerId: 'missing', model: 'whisper-1' }), /语音识别/);
  const savedAnthropic = await ai.saveProvider({
    name: 'Claude', protocol: 'anthropic', endpoint: 'https://api.anthropic.com/v1/messages',
    key: 'k2', models: ['claude-test'], enabled: true,
  });
  const anthropicId = savedAnthropic.providers.find(item => item.protocol === 'anthropic').id;
  await assert.rejects(() => ai.setSpeech({ providerId: anthropicId, model: 'whisper-1' }), /不支持语音识别/);
  assert.deepStrictEqual(ai.read().speech, { providerId: openaiId, model: 'whisper-1' }, '非法 setSpeech 不应改动已有选择');
  const emptyAudio = await ai.transcribe({ audio: new Uint8Array(0), mime: 'audio/webm' });
  assert.strictEqual(emptyAudio.error, t('ai.error.speech.audioEmpty'));
  const fetchCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ text: '打开书签' }) };
  };
  try {
    const transcribed = await ai.transcribe({ audio: audioBytes, mime: 'audio/webm', language: 'zh' });
    assert.deepStrictEqual(transcribed, { text: '打开书签' });
    assert.strictEqual(fetchCalls.length, 1);
    assert.strictEqual(fetchCalls[0].url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.strictEqual(fetchCalls[0].init.headers.Authorization, 'Bearer k1');
    assert.strictEqual(fetchCalls[0].init.body.get('model'), 'whisper-1');
    assert.strictEqual(fetchCalls[0].init.body.get('language'), 'zh');
  } finally {
    globalThis.fetch = originalFetch;
  }
  const removed = await ai.removeProvider({ id: openaiId });
  assert.strictEqual(removed.speech.providerId, openaiId, '删除提供商不自动清除选择，由 speechStatus 报错提示');
  assert.strictEqual(ai.speechStatus().configured, false);
  assert.strictEqual(ai.speechStatus().error, t('ai.error.speech.providerMissing'));
  const cleared = await ai.save({ providers: [], translation: null, speech: null });
  assert.strictEqual(cleared.speech, null);
  assert.deepStrictEqual(ai.speechStatus(), { configured: false, error: t('ai.error.noSpeechModel') });

  console.log('speech tests passed');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
