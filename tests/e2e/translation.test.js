const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { webContents } = require('electron');
const { openAI } = require('../../src/main/ai');
const { openTranslation } = require('../../src/main/translation');

async function checkTranslation({ directory, ui, chooseTool, until, origin }) {
  ui.getOwnerBrowserWindow().hide();
  ui.setBackgroundThrottling(false);
  let page;
  const requests = [];
  let mode = 'success';
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(`<!doctype html><title>翻译验证</title><style>body{padding:20px}p,button,input,pre{margin:20px;display:block}</style>
        <p id="paragraph">The morning sunlight passes through the leaves.</p>
        <button id="control">Continue reading</button><input id="input" value="Editable text">
        <pre id="code">const greeting = 'Hello';</pre><p id="long">${'x'.repeat(12001)}</p>`);
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ body: JSON.parse(Buffer.concat(chunks)), headers: request.headers, url: request.url });
    if (mode === 'delay') await new Promise(resolve => setTimeout(resolve, 250));
    response.setHeader('Content-Type', 'application/json');
    if (mode === 'unauthorized') response.writeHead(401);
    response.end(JSON.stringify(mode === 'empty' ? {} : { choices: [{ message: { content: '清晨，阳光穿过树叶。' } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const evaluate = script => ui.executeJavaScript(script);
  const navigate = async url => {
    await evaluate('window.browser.act("navigate", ' + JSON.stringify(url) + ')');
    await until(() => page.getURL() === url && !page.isLoading());
  };
  const text = async () => {
    const { root } = await page.debugger.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
    return JSON.stringify(root);
  };
  const pointAt = async selector => {
    await until(() => evaluate('document.querySelector("#translation-panel").hidden'));
    const bounds = await page.executeJavaScript(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      element.scrollIntoView({block: 'center'});
      const rect = element.getBoundingClientRect();
      return {x: Math.round(rect.x + 5), y: Math.round(rect.y + 5)};
    })()`);
    await page.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
    await page.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...bounds });
    await page.executeJavaScript('new Promise(resolve => setTimeout(resolve, 50))');
  };
  const key = (type, value, code, windowsVirtualKeyCode, modifiers) => page.debugger.sendCommand('Input.dispatchKeyEvent', {
    type, key: value, code, windowsVirtualKeyCode, modifiers,
  });
  const control = async () => {
    await key('rawKeyDown', 'Control', 'ControlLeft', 17, 2);
    await key('keyUp', 'Control', 'ControlLeft', 17, 0);
  };
  try {
    await evaluate('window.browser.act("navigate", ' + JSON.stringify(endpoint + '/page') + ')');
    page = await until(() => webContents.getAllWebContents().find(contents => contents.getURL() === endpoint + '/page' && !contents.isLoading()));
    page.setBackgroundThrottling(false);
    page.debugger.attach('1.3');
    await page.debugger.sendCommand('DOM.enable');
    await pointAt('#paragraph');
    await control();
    await until(async () => (await text()).includes('请在浏览器菜单'));
    await control();
    await until(() => page.executeJavaScript('!document.querySelector("[data-duanyi]")'));
    chooseTool('ai');
    await until(() => evaluate('!document.querySelector("#ai-panel").hidden && !document.querySelector("#ai-save").disabled'));
    await evaluate(`(() => {
      const form = document.querySelector('#ai-form');
      for (const [name, value] of Object.entries({ endpoint: ${JSON.stringify(endpoint)}, model: 'fixture-model', key: 'translation-test-secret' })) {
        form.elements[name].value = value;
        form.elements[name].dispatchEvent(new Event('input', { bubbles: true }));
      }
      form.requestSubmit();
    })()`);
    await until(() => evaluate('document.querySelector("#ai-status").textContent.startsWith("AI 设置已保存")'));
    assert.equal(await evaluate('document.querySelector("#ai-form").elements.endpoint.value'), endpoint);
    const file = path.join(directory, 'translation.bin');
    const aiFile = path.join(directory, 'ai.bin');
    assert.ok(!(await fs.readFile(aiFile)).includes(Buffer.from('translation-test-secret')));
    const ai = await openAI(aiFile, file);
    assert.equal(ai.read().model, 'fixture-model');
    chooseTool('translation');
    await until(() => evaluate('!document.querySelector("#translation-panel").hidden && !document.querySelector("#translation-save").disabled'));
    await evaluate(`document.querySelector('[data-palette="1"]').click(); document.querySelector('#translation-form').requestSubmit()`);
    await until(() => evaluate('document.querySelector("#translation-status").textContent.startsWith("设置已保存")'));
    assert.equal((await openTranslation(file, ai)).read().palette, 1);
    assert.equal(requests.length, 0);
    await evaluate('document.querySelector("#dismiss-translation").click()');
    await pointAt('#paragraph');
    await control();
    await until(async () => (await text()).includes('清晨，阳光穿过树叶。'));
    assert.ok((await text()).includes('rgba(54, 133, 238, 0.11)'));
    chooseTool('translation');
    await until(() => evaluate('!document.querySelector("#translation-panel").hidden && !document.querySelector("#translation-save").disabled'));
    await evaluate(`document.querySelector('[data-palette="4"]').click(); document.querySelector('#translation-form').requestSubmit()`);
    await until(() => evaluate('document.querySelector("#translation-status").textContent.startsWith("设置已保存")'));
    await until(async () => (await text()).includes('rgba(144, 101, 215, 0.12)'));
    await evaluate('document.querySelector("#dismiss-translation").click()');
    await pointAt('#paragraph');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers.authorization, 'Bearer translation-test-secret');
    assert.equal(requests[0].headers.cookie, undefined);
    assert.equal(requests[0].headers.origin, undefined);
    assert.equal(requests[0].url, '/');
    assert.equal(requests[0].body.messages[1].content, 'The morning sunlight passes through the leaves.');
    assert.ok(requests[0].body.messages[0].content.includes('简体中文'));
    await control();
    await until(() => page.executeJavaScript('!document.querySelector("[data-duanyi]")'));
    await pointAt('#control');
    await control();
    await until(async () => (await text()).includes('清晨，阳光穿过树叶。'));
    assert.equal(requests.at(-1).body.messages[1].content, 'Continue reading');
    await control();
    await until(() => page.executeJavaScript('!document.querySelector("[data-duanyi]")'));
    assert.equal(await page.executeJavaScript('document.querySelector("#control").parentElement.tagName'), 'BODY');
    await pointAt('#paragraph');
    await key('rawKeyDown', 'Control', 'ControlLeft', 17, 2);
    await key('rawKeyDown', 'c', 'KeyC', 67, 2);
    await key('keyUp', 'c', 'KeyC', 67, 2);
    await key('keyUp', 'Control', 'ControlLeft', 17, 0);
    await page.executeJavaScript('new Promise(resolve => setTimeout(resolve, 100))');
    assert.equal(await page.executeJavaScript('Boolean(document.querySelector("[data-duanyi]"))'), false);
    await pointAt('#input');
    await page.executeJavaScript('document.querySelector("#input").focus()');
    await control();
    await page.executeJavaScript('new Promise(resolve => setTimeout(resolve, 100))');
    assert.equal(requests.length, 2);
    await page.executeJavaScript('document.activeElement.blur()');
    await pointAt('#long');
    await control();
    await until(async () => (await text()).includes('文本超过 12,000'));
    assert.equal(requests.length, 2);
    await control();
    await pointAt('#code');
    mode = 'unauthorized';
    await control();
    await until(async () => (await text()).includes('请检查 API Key（HTTP 401）'));
    await control();
    mode = 'empty';
    await control();
    await until(async () => (await text()).includes('接口未返回文本'));
    await control();
    mode = 'delay';
    await control();
    await until(() => page.executeJavaScript('Boolean(document.querySelector("[data-duanyi]"))'));
    await control();
    await page.executeJavaScript('new Promise(resolve => setTimeout(resolve, 400))');
    assert.equal(await page.executeJavaScript('Boolean(document.querySelector("[data-duanyi]"))'), false);
    chooseTool('ai');
    await until(() => evaluate('!document.querySelector("#ai-panel").hidden && !document.querySelector("#ai-save").disabled'));
    assert.equal(await evaluate('document.querySelector("#ai-form").elements.endpoint.value'), endpoint);
    await evaluate(`const input = document.querySelector('#ai-endpoint');
      input.value = 'http://example.com/v1'; input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#ai-form').requestSubmit()`);
    await until(() => evaluate('document.querySelector("#ai-status").textContent.includes("HTTPS")'));
    assert.equal((await openAI(aiFile, file)).read().endpoint, endpoint);
    assert.equal(await evaluate('document.querySelector("#ai-key").value'), '');
    await evaluate('document.querySelector("#dismiss-ai").click()');
    assert.equal(await page.executeJavaScript('typeof window.browser'), 'undefined');
    assert.equal(await page.executeJavaScript('typeof require'), 'undefined');
    mode = 'success';
    const addressFile = path.join(directory, 'translation-address.bin');
    const addressStore = await openAI(addressFile, path.join(directory, 'unused-legacy.bin'));
    for (const suffix of ['', '/', '/v1', '/v1/', '/v1?token=fixture']) {
      const address = endpoint + suffix;
      const settings = { provider: 'custom', protocol: 'openai', endpoint: address, key: '', model: 'fixture-model' };
      assert.equal((await addressStore.save(settings)).endpoint, address);
      assert.equal((await openAI(addressFile, file)).read().endpoint, address);
      assert.deepEqual(await addressStore.generate('Translate.', 'Hello'), { result: '清晨，阳光穿过树叶。' });
      assert.equal(requests.at(-1).url, suffix || '/');
    }
    await checkOllama(directory);
    console.log('通过翻译设置、加密存储、Ctrl 交互、控件恢复、配色及接口错误验证');
  } finally {
    if (page.debugger.isAttached()) page.debugger.detach();
    await navigate(origin + '/');
    await new Promise(resolve => server.close(resolve));
  }
}

async function checkOllama(directory) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ url: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks)) });
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ message: { content: '本地模型译文' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const file = path.join(directory, 'ollama-translation.bin');
    const ai = await openAI(path.join(directory, 'ollama-ai.bin'), file);
    const store = await openTranslation(file, ai);
    await store.save({ language: 'English', palette: 0 });
    await ai.save({ provider: 'ollama', protocol: 'ollama', endpoint: 'http://127.0.0.1:' + server.address().port + '/api/chat', key: '', model: 'local-model' });
    assert.deepEqual(await store.translate('你好'), { result: '本地模型译文' });
    assert.equal(requests[0].url, '/api/chat');
    assert.equal(requests[0].body.think, false);
    assert.equal(requests[0].body.stream, false);
    assert.equal(requests[0].body.model, 'local-model');
    assert.equal(requests[0].headers.authorization, undefined);
    assert.equal(requests[0].headers.origin, undefined);
    console.log('通过 Ollama 本地接口协议验证');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

module.exports = { checkTranslation };
