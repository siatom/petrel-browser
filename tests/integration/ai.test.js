const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { app, safeStorage } = require('electron');
const { openAI } = require('../../src/main/ai');
const { openTranslation } = require('../../src/main/translation');

async function run() {
  await app.whenReady();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'petrel-ai-'));
  const file = path.join(directory, 'ai.bin');
  const legacyFile = path.join(directory, 'translation.bin');
  const requests = [];
  let status = 200;
  let mode = 'text';
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ headers: request.headers, url: request.url, body: JSON.parse(Buffer.concat(chunks)) });
    response.writeHead(status, { 'Content-Type': 'application/json', ...(status === 302 && { Location: '/redirect-target' }) });
    if (mode === 'invalid') return response.end('<html>invalid</html>');
    if (mode === 'empty') return response.end('{}');
    response.end(JSON.stringify({
      choices: [{ message: { content: '测试文本' } }],
      message: { content: '测试文本' },
      content: [{ type: 'thinking', thinking: 'internal' }, { type: 'text', text: '测试文本' }],
      candidates: [{ content: { parts: [{ thought: true, text: 'internal' }, { text: '测试文本' }] } }],
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const settings = { provider: 'custom', protocol: 'openai', endpoint: origin + '/chat/completions', model: 'integration-model', key: 'integration-secret' };
  try {
    let ai = await openAI(file, legacyFile);
    assert.equal(ai.read(), null);
    assert.match((await ai.generate('Translate.', 'Hello')).error, /“AI”/);
    const previous = { endpoint: settings.endpoint, key: settings.key, model: settings.model, language: 'English', palette: 4 };
    await fs.writeFile(legacyFile, await safeStorage.encryptStringAsync(JSON.stringify(previous)));
    ai = await openAI(file, legacyFile);
    assert.deepEqual(ai.read(), settings);
    let translation = await openTranslation(legacyFile, ai);
    assert.deepEqual(translation.read(), { language: 'English', palette: 4 });
    const legacy = JSON.parse((await safeStorage.decryptStringAsync(await fs.readFile(legacyFile))).result);
    assert.deepEqual(legacy, { language: 'English', palette: 4 });
    assert.equal((await fs.readFile(file)).includes(Buffer.from(settings.key)), false);
    assert.deepEqual(await translation.translate('你好'), { result: '测试文本' });
    assert.ok(requests.at(-1).body.messages[0].content.includes('English'));
    assert.equal(requests.at(-1).body.messages[1].content, '你好');

    for (const protocol of ['openai', 'anthropic', 'gemini', 'ollama']) {
      const draft = { ...settings, protocol, key: protocol === 'ollama' ? '' : settings.key };
      assert.deepEqual(await ai.test(draft), { result: '测试文本' });
      const { headers, body, url } = requests.at(-1);
      assert.equal(headers.cookie, undefined);
      assert.equal(headers.origin, undefined);
      if (protocol === 'anthropic') {
        assert.equal(headers['x-api-key'], settings.key);
        assert.equal(headers['anthropic-version'], '2023-06-01');
        assert.equal(headers.authorization, undefined);
        assert.equal(body.max_tokens, 256);
        assert.equal(body.messages[0].role, 'user');
        assert.equal(typeof body.system, 'string');
      } else if (protocol === 'gemini') {
        assert.equal(headers['x-goog-api-key'], settings.key);
        assert.equal(headers.authorization, undefined);
        assert.equal(url, '/chat/completions/models/integration-model:generateContent');
        assert.equal(body.contents[0].role, 'user');
        assert.equal(body.generationConfig.maxOutputTokens, 256);
      } else {
        assert.equal(body.model, settings.model);
        assert.equal(body.stream, false);
        assert.equal(headers.authorization, protocol === 'ollama' ? undefined : 'Bearer ' + settings.key);
        if (protocol === 'ollama') assert.equal(body.think, false);
      }
      assert.deepEqual(ai.read(), settings);
      await ai.save(draft);
      assert.deepEqual(await translation.translate('hello'), { result: '测试文本' });
      await ai.save(settings);
    }
    for (const code of [400, 401, 403, 404, 429, 500]) {
      status = code;
      assert.ok((await ai.test(settings)).error.includes('HTTP ' + code));
    }
    status = 302;
    const count = requests.length;
    assert.match((await ai.test(settings)).error, /请求失败/);
    assert.equal(requests.length, count + 1);
    status = 200;
    mode = 'empty';
    assert.match((await ai.test(settings)).error, /未返回文本/);
    mode = 'invalid';
    assert.match((await ai.test(settings)).error, /响应格式/);
    mode = 'text';
    for (const endpoint of ['http://example.com/api', 'https://user:password@example.com', 'https://example.com/#fragment', 'invalid']) {
      assert.throws(() => ai.save({ ...settings, endpoint }));
    }
    assert.throws(() => ai.save({ ...settings, endpoint: 'https://example.com', key: '' }), /API Key/);
    assert.throws(() => ai.test({ ...settings, key: 'bad\nkey' }), /有效/);
    assert.throws(() => ai.test({ ...settings, protocol: 'unknown' }), /有效/);
    for (const suffix of ['', '/', '/v1', '/v1/', '/v1?token=fixture']) {
      await ai.save({ ...settings, endpoint: origin + suffix });
      assert.deepEqual(await ai.generate('Translate.', 'Hello'), { result: '测试文本' });
      assert.equal(requests.at(-1).url, suffix || '/');
    }
    await Promise.all([ai.save(settings), ai.save({ ...settings, model: 'latest-model' })]);
    assert.equal((await openAI(file, legacyFile)).read().model, 'latest-model');
    await translation.save({ language: '日本語', palette: 2, key: 'discarded', model: 'discarded' });
    translation = await openTranslation(legacyFile, ai);
    assert.deepEqual(translation.read(), { language: '日本語', palette: 2 });
    await translation.translate('Hello');
    assert.ok(requests.at(-1).body.messages[0].content.includes('日本語'));
    assert.equal(requests.at(-1).body.model, 'latest-model');
    const beforeInvalid = requests.length;
    assert.match((await translation.translate('')).error, /12,000/);
    assert.match((await translation.translate('x'.repeat(12001))).error, /12,000/);
    assert.equal(requests.length, beforeInvalid);
    const localLegacy = path.join(directory, 'local-translation.bin');
    await fs.writeFile(localLegacy, await safeStorage.encryptStringAsync(JSON.stringify({ ...previous, endpoint: origin + '/api/chat', key: '' })));
    assert.equal((await openAI(path.join(directory, 'local-ai.bin'), localLegacy)).read().protocol, 'ollama');
    console.log('通过 AI 四种协议、API Key 测试、接口错误、配置加密、旧配置迁移及翻译集成验证');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

run().then(() => app.exit(0)).catch(error => {
  console.error(error);
  app.exit(1);
});
