const providers = require('../shared/ai-providers.json');
const { openEncryptedSettings } = require('./encrypted-settings');

function normalizeAI(value) {
  const { provider, protocol, endpoint, key, model } = value ?? {};
  if (!providers.some(item => item.id === provider) || !['openai', 'anthropic', 'gemini', 'ollama'].includes(protocol) ||
      [endpoint, key, model].some(item => typeof item !== 'string') ||
      endpoint.length > 4096 || key.length > 8192 || model.length > 256 || !model.trim() || /[\r\n]/.test(key)) {
    throw new Error('请填写有效的 AI 接口设置。');
  }
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('请输入有效的 API 地址。'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || local && url.protocol === 'http:') || url.username || url.password || url.hash) {
    throw new Error('请使用 HTTPS 地址或本机 HTTP 地址，移除用户信息和片段。');
  }
  if (!local && !key.trim()) throw new Error('请填写 API Key。');
  return { provider, protocol, endpoint: endpoint.trim(), key: key.trim(), model: model.trim() };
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
      const hint = { 400: '请检查模型名称和请求协议', 401: '请检查 API Key', 403: '请检查访问权限', 404: '请检查接口地址和模型名称', 429: '请检查额度或稍后重试' };
      return { error: (hint[response.status] || '模型请求失败') + '（HTTP ' + response.status + '）' };
    }
    const data = await response.json();
    let result = data.choices?.[0]?.message?.content;
    if (protocol === 'ollama') result = data.message?.content;
    if (protocol === 'anthropic') result = data.content?.filter(item => item.type === 'text').map(item => item.text).join('\n');
    if (protocol === 'gemini') result = data.candidates?.[0]?.content?.parts?.filter(item => !item.thought).map(item => item.text ?? '').join('\n');
    return typeof result === 'string' && result.trim() ? { result: result.trim() } : { error: '接口未返回文本，请检查模型和响应格式。' };
  } catch (error) {
    return { error: error.name === 'TimeoutError' ? '请求超时，请重试。' : '请求失败，请检查网络、接口地址和响应格式。' };
  }
}

async function openAI(file, legacyFile) {
  const store = await openEncryptedSettings(file, normalizeAI);
  if (!store.read()) {
    const legacy = await openEncryptedSettings(legacyFile, value => value);
    const previous = legacy.read();
    if (previous?.endpoint) {
      const preset = providers.find(item => item.endpoint === previous.endpoint);
      await store.save({ ...previous, provider: preset?.id ?? 'custom', protocol: new URL(previous.endpoint).pathname === '/api/chat' ? 'ollama' : 'openai' });
    }
  }
  return {
    read: store.read,
    save: store.save,
    test: value => requestAI(normalizeAI(value), 'Reply briefly.', 'Reply with OK.', 256, 15000),
    generate(system, text) {
      const settings = store.read();
      if (!settings) return Promise.resolve({ error: '请在浏览器菜单的“AI”中保存模型设置。' });
      return requestAI(settings, system, text, 8192, 29000);
    },
  };
}

module.exports = { openAI };
