const { randomUUID } = require('node:crypto');
const presets = require('../shared/ai-providers.json');
const { openEncryptedSettings } = require('./encrypted-settings');

const protocols = ['openai', 'anthropic', 'gemini', 'ollama'];
const localHosts = ['localhost', '127.0.0.1', '[::1]'];
const maxProviders = 64;
const maxModels = 100;

function normalizeLegacyAI(value) {
  const { provider, protocol, endpoint, key, model } = value ?? {};
  if (!presets.some(item => item.id === provider) || !protocols.includes(protocol) ||
      [endpoint, key, model].some(item => typeof item !== 'string') ||
      endpoint.length > 4096 || key.length > 8192 || model.length > 256 || !model.trim() || /[\r\n]/.test(key)) {
    throw new Error('请填写有效的 AI 接口设置。');
  }
  const connection = validateConnection({ protocol, endpoint, key });
  return { provider, ...connection, model: model.trim() };
}

function validateConnection({ protocol, endpoint, key }) {
  if (!protocols.includes(protocol) || typeof endpoint !== 'string' || typeof key !== 'string' ||
      endpoint.length > 4096 || key.length > 8192 || /[\r\n]/.test(key)) {
    throw new Error('请填写有效的 AI 接口设置。');
  }
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('请输入有效的 API 地址。'); }
  const local = localHosts.includes(url.hostname);
  if (!(url.protocol === 'https:' || local && url.protocol === 'http:') || url.username || url.password || url.hash) {
    throw new Error('请使用 HTTPS 地址或本机 HTTP 地址，移除用户信息和片段。');
  }
  if (!local && !key.trim()) throw new Error('请填写 API Key。');
  return { protocol, endpoint: endpoint.trim(), key: key.trim() };
}

function normalizeModel(value) {
  if (typeof value !== 'string') throw new Error('请填写有效的模型名称。');
  const model = value.trim();
  if (!model || model.length > 256 || /[\r\n]/.test(model)) throw new Error('请填写有效的模型名称。');
  return model;
}

function normalizeModels(value) {
  if (!Array.isArray(value) || !value.length || value.length > maxModels) {
    throw new Error('请至少填写一个可用模型。');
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
  if (!name || name.length > 128 || /[\r\n]/.test(name)) throw new Error('请填写提供商名称。');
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
    throw new Error('请选择有效的翻译模型。');
  }
  return { providerId: value.providerId, model: value.model.trim() };
}

function normalizeStore(value) {
  if (value && typeof value === 'object' && Array.isArray(value.providers)) {
    if (value.providers.length > maxProviders) throw new Error('模型提供商数量过多。');
    const ids = new Set();
    const providers = value.providers.map(item => {
      const id = typeof item?.id === 'string' && item.id && item.id.length <= 80 && !ids.has(item.id) ? item.id : randomUUID();
      ids.add(id);
      return normalizeProvider(item, id);
    });
    return { providers, translation: normalizeSelection(value.translation) };
  }
  if (value && typeof value === 'object' && ['provider', 'protocol', 'endpoint', 'key', 'model'].some(key => key in value)) {
    const legacy = normalizeLegacyAI(value);
    const preset = presets.find(item => item.id === legacy.provider);
    const id = randomUUID();
    return {
      providers: [{
        id,
        name: preset?.name ?? '自定义接口',
        preset: legacy.provider,
        protocol: legacy.protocol,
        endpoint: legacy.endpoint,
        key: legacy.key,
        models: [legacy.model],
        enabled: true,
      }],
      translation: { providerId: id, model: legacy.model },
      migrated: true,
    };
  }
  return { providers: [], translation: null };
}

function selectionError(state, selection) {
  const provider = state.providers.find(item => item.id === selection.providerId);
  if (!provider) return '所选翻译模型不可用：提供商已不存在，请重新选择翻译模型。';
  if (!provider.enabled) return '所选翻译模型不可用：提供商“' + provider.name + '”已停用，请重新选择翻译模型。';
  if (!provider.models.includes(selection.model)) {
    return '所选翻译模型不可用：提供商“' + provider.name + '”未提供模型“' + selection.model + '”，请重新选择翻译模型。';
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

  const raw = () => store.read() ?? { providers: [], translation: null };
  const publicState = value => ({
    providers: value.providers.map(provider => ({ ...provider, models: [...provider.models] })),
    translation: value.translation ? { ...value.translation } : null,
  });
  let queue = Promise.resolve();
  function mutate(apply) {
    const run = queue.then(async () => {
      const current = raw();
      const draft = {
        providers: current.providers.map(provider => ({ ...provider, models: [...provider.models] })),
        translation: current.translation ? { ...current.translation } : null,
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
        return mutate(() => ({ providers: next.providers, translation: next.translation }));
      }
      const legacy = normalizeLegacyAI(value);
      return mutate(state => {
        const preset = presets.find(item => item.id === legacy.provider);
        let provider = state.providers.find(item => item.preset === legacy.provider && item.endpoint === legacy.endpoint);
        if (!provider) {
          if (state.providers.length >= maxProviders) throw new Error('模型提供商数量已达上限。');
          provider = {
            id: randomUUID(),
            name: preset?.name ?? '自定义接口',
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
          if (index < 0) throw new Error('要编辑的提供商不存在。');
          state.providers[index] = normalizeProvider(input, id);
        } else {
          if (state.providers.length >= maxProviders) throw new Error('模型提供商数量已达上限。');
          state.providers.push(normalizeProvider(input, randomUUID()));
        }
        return state;
      });
    },
    setProviderEnabled(value) {
      const { id, enabled } = value ?? {};
      if (typeof id !== 'string' || !id || typeof enabled !== 'boolean') throw new Error('无效的提供商操作。');
      return mutate(state => {
        const provider = state.providers.find(item => item.id === id);
        if (!provider) throw new Error('提供商不存在，可能已被删除。');
        provider.enabled = enabled;
        return state;
      });
    },
    removeProvider(value) {
      const id = value?.id;
      if (typeof id !== 'string' || !id) throw new Error('无效的提供商操作。');
      return mutate(state => {
        const index = state.providers.findIndex(item => item.id === id);
        if (index < 0) throw new Error('提供商不存在，可能已被删除。');
        state.providers.splice(index, 1);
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
            ? '没有已启用的 AI 模型提供商，请先在 petrel://ai 中启用提供商。'
            : '请先在 petrel://ai 中添加并启用模型提供商。',
        };
      }
      return requestAI({ ...provider, model: provider.models[0] }, system, text, 8192, 29000);
    },
    async translate(system, text) {
      const state = raw();
      if (!state.translation) return { error: '尚未选择翻译模型，请打开 petrel://translation 选择可用的模型。' };
      const error = selectionError(state, state.translation);
      if (error) return { error };
      const provider = state.providers.find(item => item.id === state.translation.providerId);
      return requestAI({ ...provider, model: state.translation.model }, system, text, 8192, 29000);
    },
  };
}

module.exports = { openAI };
