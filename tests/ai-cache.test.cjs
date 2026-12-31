'use strict';

// C3 Prompt 缓存适配与 usage 归一化单测（纯 Node，mock globalThis.fetch）：
// 1) Anthropic 请求体：system 变为带 cache_control 的文本块数组、tools 最后一个带 cache_control、
//    messages（tool_use / tool_result）转换保持、无 system / 无 tools 容错、流式与非流式；
// 2) OpenAI 兼容请求体：非流式 / 流式结构与 tools 不变（流式带 stream_options.include_usage）；
// 3) usage 归一化：OpenAI（prompt_tokens_details.cached_tokens / cached_tokens / DeepSeek
//    prompt_cache_hit_tokens）、Anthropic（cache_read_input_tokens，流式 message_start + message_delta 合并）、
//    Gemini（cachedContentTokenCount，流式与非流式）、Ollama（无 cachedTokens）、无缓存字段时不含 cachedTokens；
// 4) beforeSend 兼容：改写后的 payload 继续应用缓存标记；返回 error 时不发请求；
// 5) 流式内容拼接与 toolCalls 解析保持正常。

const assert = require('node:assert');
const { chatAI } = require('../src/main/ai');

const OPENAI_SETTINGS = {
  endpoint: 'https://api.example.com/v1/chat/completions',
  key: 'test-key',
  model: 'test-model',
  protocol: 'openai',
};
const ANTHROPIC_SETTINGS = {
  endpoint: 'https://api.example.com/v1/messages',
  key: 'test-key',
  model: 'test-model',
  protocol: 'anthropic',
};
const GEMINI_SETTINGS = {
  endpoint: 'https://generativelanguage.example.com/v1beta',
  key: 'test-key',
  model: 'gemini-test',
  protocol: 'gemini',
};
const OLLAMA_SETTINGS = {
  endpoint: 'http://localhost:11434/api/chat',
  key: '',
  model: 'llama-test',
  protocol: 'ollama',
};

const ANTHROPIC_SYSTEM = '你是海燕助手，遵守规则。';
const WAIT_TOOL = { name: 'wait', description: '等待', parameters: { type: 'object', properties: { ms: { type: 'integer' } } } };
const READ_TOOL = { name: 'read_page', description: '读取页面', parameters: { type: 'object', properties: { selector: { type: 'string' } } } };

function jsonResponse(body, { status = 200, contentType = 'application/json' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    json: async () => body,
  };
}

// 模拟 SSE 响应：parts 为按顺序下发的文本分片（允许一条 data 行跨分片，验证 readLines 缓冲）。
function streamResponse(parts, contentType = 'text/event-stream') {
  const encoder = new TextEncoder();
  const queue = parts.map(part => encoder.encode(part));
  return {
    ok: true,
    status: 200,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    body: {
      getReader() {
        return {
          async read() {
            if (!queue.length) return { done: true, value: undefined };
            return { done: false, value: queue.shift() };
          },
          releaseLock() {},
        };
      },
    },
  };
}

function installFetchMock(responder) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    if (responder) return responder(url, init, calls.length);
    return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function sseLine(payload) {
  return 'data: ' + (typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n\n';
}

// ---------------------------------------------------------------------------
// 1. Anthropic 请求体：cache_control 标记
// ---------------------------------------------------------------------------

async function testAnthropicRequestShape() {
  // ---- system + 多个 tools + tool_use/tool_result 历史：system/tools 打标，messages 保持原转换 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'done' }] }));
    const toolSnapshot = JSON.parse(JSON.stringify([WAIT_TOOL, READ_TOOL]));
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: ANTHROPIC_SYSTEM,
      messages: [
        { role: 'user', content: '读取页面' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_page', arguments: { selector: '#main' } }] },
        { role: 'tool', toolCallId: 'c1', name: 'read_page', content: '{"text":"正文"}' },
        { role: 'tool', toolCallId: 'c2', name: 'wait', content: '{"ok":true}' },
        { role: 'assistant', content: '已经读完了' },
      ],
      tools: [WAIT_TOOL, READ_TOOL],
    });
    assert.strictEqual(mock.calls.length, 1);
    const body = mock.calls[0].body;
    assert.strictEqual(mock.calls[0].url, ANTHROPIC_SETTINGS.endpoint);
    // 基本字段仍为合法 Anthropic 格式
    assert.strictEqual(body.model, 'test-model');
    assert.strictEqual(body.max_tokens, 4096);
    assert.strictEqual(body.stream, undefined, '非流式不带 stream');
    // system：数组形式，文本块带 ephemeral 缓存标记
    assert.ok(Array.isArray(body.system), 'system 应为数组');
    assert.deepStrictEqual(body.system, [
      { type: 'text', text: ANTHROPIC_SYSTEM, cache_control: { type: 'ephemeral' } },
    ]);
    // tools：仅最后一个带 cache_control，其余不带
    assert.strictEqual(body.tools.length, 2);
    assert.deepStrictEqual(body.tools[0], {
      name: 'wait', description: '等待', input_schema: { type: 'object', properties: { ms: { type: 'integer' } } },
    });
    assert.deepStrictEqual(body.tools[1], {
      name: 'read_page', description: '读取页面', input_schema: { type: 'object', properties: { selector: { type: 'string' } } },
      cache_control: { type: 'ephemeral' },
    });
    assert.ok(!('cache_control' in body.tools[0]), '非末尾工具不得带 cache_control');
    // 不修改调用方传入的工具对象
    assert.deepStrictEqual([WAIT_TOOL, READ_TOOL], toolSnapshot);
    // messages 结构：tool_result 合并进同一条 user 消息；assistant 的 tool_use 保持；不额外加 cache_control
    assert.deepStrictEqual(body.messages, [
      { role: 'user', content: [{ type: 'text', text: '读取页面' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read_page', input: { selector: '#main' } }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: '{"text":"正文"}' },
          { type: 'tool_result', tool_use_id: 'c2', content: '{"ok":true}' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: '已经读完了' }] },
    ]);
    assert.ok(!JSON.stringify(body.messages).includes('cache_control'), 'messages 不注入 cache_control');
    assert.ok(!JSON.stringify(body.messages).includes('toolResults'), 'toolResults 临时标记必须清理');
    assert.strictEqual(result.content, 'done');
    assert.deepStrictEqual(result.toolCalls, []);
    mock.restore();
  }

  // ---- 无 system、无 tools：不报错，body 不含 system / tools ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'plain' }] }));
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      messages: [{ role: 'user', content: 'hello' }],
    });
    const body = mock.calls[0].body;
    assert.strictEqual('system' in body, false);
    assert.strictEqual('tools' in body, false);
    assert.deepStrictEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]);
    assert.strictEqual(result.content, 'plain');
    mock.restore();
  }

  // ---- 仅 system 无 tools；仅 tools 无 system ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    await chatAI(ANTHROPIC_SETTINGS, { system: 'S', messages: [{ role: 'user', content: 'hi' }] });
    let body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [{ type: 'text', text: 'S', cache_control: { type: 'ephemeral' } }]);
    assert.strictEqual('tools' in body, false);
    mock.restore();

    const mock2 = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    await chatAI(ANTHROPIC_SETTINGS, { messages: [{ role: 'user', content: 'hi' }], tools: [WAIT_TOOL] });
    body = mock2.calls[0].body;
    assert.strictEqual('system' in body, false);
    assert.ok(body.tools[0].cache_control && body.tools[0].cache_control.type === 'ephemeral');
    mock2.restore();
  }

  // ---- 流式请求体：stream===true 且缓存标记同样生效 ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }),
      sseLine({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sseLine({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }),
      sseLine({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
      sseLine({ type: 'message_stop' }),
    ]));
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: ANTHROPIC_SYSTEM,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL],
    }, undefined, () => {});
    const body = mock.calls[0].body;
    assert.strictEqual(body.stream, true);
    assert.deepStrictEqual(body.system, [{ type: 'text', text: ANTHROPIC_SYSTEM, cache_control: { type: 'ephemeral' } }]);
    assert.ok(body.tools[0].cache_control);
    assert.strictEqual(result.content, 'hi');
    mock.restore();
  }
}

// ---------------------------------------------------------------------------
// 2. OpenAI 兼容请求体不变
// ---------------------------------------------------------------------------

async function testOpenAIRequestShape() {
  // ---- 非流式：精确字节结构不变，tools 结构不变 ----
  {
    const mock = installFetchMock();
    const result = await chatAI(OPENAI_SETTINGS, {
      system: 'S1',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'wait', arguments: { ms: 10 } }] },
        { role: 'tool', toolCallId: 'c1', name: 'wait', content: '{"ok":true}' },
      ],
      tools: [WAIT_TOOL],
    });
    assert.strictEqual(
      mock.calls[0].init.body,
      '{"model":"test-model","stream":false,"messages":[{"role":"system","content":"S1"},{"role":"user","content":"hi"},{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"wait","arguments":"{\\"ms\\":10}"}}]},{"role":"tool","tool_call_id":"c1","content":"{\\"ok\\":true}"}],"tools":[{"type":"function","function":{"name":"wait","description":"等待","parameters":{"type":"object","properties":{"ms":{"type":"integer"}}}}}],"tool_choice":"auto"}',
    );
    assert.strictEqual(mock.calls[0].body.stream_options, undefined);
    assert.strictEqual(mock.calls[0].init.headers.Authorization, 'Bearer test-key');
    assert.strictEqual(result.content, 'ok');
    assert.strictEqual(result.usage, undefined, '无 usage 时不产出字段');
    mock.restore();
  }

  // ---- 流式：stream=true 且 stream_options.include_usage===true，tools 结构不变 ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ choices: [{ delta: { content: '你' } }] }),
      sseLine({ choices: [{ delta: { content: '好' } }] }),
      sseLine({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 2 } }),
      sseLine('[DONE]'),
    ]));
    const result = await chatAI(OPENAI_SETTINGS, {
      system: 'S1',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL],
    }, undefined, () => {});
    const body = mock.calls[0].body;
    assert.strictEqual(body.stream, true);
    assert.deepStrictEqual(body.stream_options, { include_usage: true });
    assert.deepStrictEqual(body.tools, [{
      type: 'function',
      function: { name: 'wait', description: '等待', parameters: { type: 'object', properties: { ms: { type: 'integer' } } } },
    }]);
    assert.strictEqual(body.tool_choice, 'auto');
    assert.ok(!mock.calls[0].init.body.includes('cache_control'), 'OpenAI 请求体不得出现 cache_control');
    assert.strictEqual(mock.calls[0].init.headers.Accept, 'text/event-stream');
    assert.strictEqual(result.content, '你好');
    assert.deepStrictEqual(result.usage, { inputTokens: 20, outputTokens: 2 });
    assert.ok(!('cachedTokens' in result.usage), '无缓存字段时不附带 cachedTokens');
    mock.restore();
  }
}

// ---------------------------------------------------------------------------
// 3. usage 归一化
// ---------------------------------------------------------------------------

async function testOpenAIUsage() {
  // ---- 非流式：prompt_tokens_details.cached_tokens ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 512 } },
    }));
    const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] });
    assert.deepStrictEqual(result.usage, { inputTokens: 1000, outputTokens: 50, cachedTokens: 512 });
    assert.strictEqual(result.usage.cachedTokens, 512);
    mock.restore();
  }

  // ---- 非流式回退：usage.cached_tokens ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      choices: [{ message: { content: 'hi' } }],
      usage: { prompt_tokens: 800, completion_tokens: 20, cached_tokens: 128 },
    }));
    const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] });
    assert.deepStrictEqual(result.usage, { inputTokens: 800, outputTokens: 20, cachedTokens: 128 });
    mock.restore();
  }

  // ---- 非流式回退：DeepSeek prompt_cache_hit_tokens（同时带 prompt_cache_miss_tokens 也不影响） ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      choices: [{ message: { content: 'hi' } }],
      usage: {
        prompt_tokens: 900,
        completion_tokens: 30,
        prompt_cache_hit_tokens: 256,
        prompt_cache_miss_tokens: 644,
      },
    }));
    const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(result.usage.cachedTokens, 256);
    assert.strictEqual(result.usage.inputTokens, 900, 'inputTokens 仍取 prompt_tokens');
    assert.strictEqual(result.usage.outputTokens, 30);
    mock.restore();
  }

  // ---- 优先级：prompt_tokens_details.cached_tokens > cached_tokens > prompt_cache_hit_tokens ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      choices: [{ message: { content: 'hi' } }],
      usage: {
        prompt_tokens: 900,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 400 },
        cached_tokens: 300,
        prompt_cache_hit_tokens: 200,
      },
    }));
    const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(result.usage.cachedTokens, 400);
    mock.restore();
  }

  // ---- 非流式：缓存字段缺失或为 0 时不附带 cachedTokens ----
  {
    for (const usage of [
      { prompt_tokens: 100, completion_tokens: 10 },
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } },
      { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0 },
    ]) {
      const mock = installFetchMock(async () => jsonResponse({ choices: [{ message: { content: 'hi' } }], usage }));
      const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] });
      assert.deepStrictEqual(result.usage, { inputTokens: 100, outputTokens: 10 });
      assert.strictEqual('cachedTokens' in result.usage, false);
      assert.strictEqual(Object.keys(result.usage).length, 2);
      mock.restore();
    }
  }

  // ---- 流式：末尾 usage chunk 带 prompt_tokens_details.cached_tokens，中间 chunk 的 usage:null 不影响 ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ choices: [{ delta: { role: 'assistant', content: '流' } }], usage: null }),
      sseLine({ choices: [{ delta: { content: '式回答' } }], usage: null }),
      sseLine({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: null }),
      sseLine({
        choices: [],
        usage: { prompt_tokens: 1200, completion_tokens: 64, prompt_tokens_details: { cached_tokens: 512 } },
      }),
      sseLine('[DONE]'),
    ]));
    const deltas = [];
    const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] }, undefined, text => deltas.push(text));
    assert.strictEqual(result.content, '流式回答');
    assert.deepStrictEqual(deltas, ['流', '式回答']);
    assert.deepStrictEqual(result.usage, { inputTokens: 1200, outputTokens: 64, cachedTokens: 512 });
    assert.strictEqual(mock.calls[0].body.stream_options.include_usage, true);
    mock.restore();
  }

  // ---- 流式：DeepSeek prompt_cache_hit_tokens ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ choices: [{ delta: { content: 'ok' } }] }),
      sseLine({ choices: [], usage: { prompt_tokens: 700, completion_tokens: 5, prompt_cache_hit_tokens: 256 } }),
      sseLine('[DONE]'),
    ]));
    const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] }, undefined, () => {});
    assert.strictEqual(result.usage.cachedTokens, 256);
    assert.strictEqual(result.usage.inputTokens, 700);
    mock.restore();
  }

  // ---- 流式：tool_calls 增量解析保持正常（带缓存命中） ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_page', arguments: '{"sel' } }] } }] }),
      sseLine({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ector":"#a"}' } }] } }] }),
      sseLine({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 200 } } }),
      sseLine('[DONE]'),
    ]));
    const result = await chatAI(OPENAI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }], tools: [READ_TOOL] }, undefined, () => {});
    assert.strictEqual(result.content, '');
    assert.deepStrictEqual(result.toolCalls, [{ id: 'call_1', name: 'read_page', arguments: { selector: '#a' } }]);
    assert.deepStrictEqual(result.usage, { inputTokens: 300, outputTokens: 12, cachedTokens: 200 });
    mock.restore();
  }
}

async function testAnthropicUsage() {
  // ---- 非流式：cache_read_input_tokens → cachedTokens，inputTokens 为总输入（input + read + creation） ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      content: [{ type: 'text', text: '回答' }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 1024, cache_creation_input_tokens: 64 },
    }));
    const result = await chatAI(ANTHROPIC_SETTINGS, { system: 'S', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(result.content, '回答');
    assert.strictEqual(result.usage.cachedTokens, 1024);
    assert.strictEqual(result.usage.inputTokens, 100 + 1024 + 64);
    assert.strictEqual(result.usage.outputTokens, 20);
    mock.restore();
  }

  // ---- 非流式：无缓存字段时不含 cachedTokens ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      content: [{ type: 'text', text: '回答' }],
      usage: { input_tokens: 100, output_tokens: 20 },
    }));
    const result = await chatAI(ANTHROPIC_SETTINGS, { system: 'S', messages: [{ role: 'user', content: 'hi' }] });
    assert.deepStrictEqual(result.usage, { inputTokens: 100, outputTokens: 20 });
    assert.ok(!('cachedTokens' in result.usage));
    mock.restore();
  }

  // ---- 非流式：cache_read_input_tokens=0 时不含 cachedTokens ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      content: [{ type: 'text', text: '回答' }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 32 },
    }));
    const result = await chatAI(ANTHROPIC_SETTINGS, { system: 'S', messages: [{ role: 'user', content: 'hi' }] });
    assert.deepStrictEqual(result.usage, { inputTokens: 132, outputTokens: 20 });
    mock.restore();
  }

  // ---- 流式：message_start 带 usage.cache_read_input_tokens，message_delta 带 usage.output_tokens ----
  {
    const startLine = sseLine({
      type: 'message_start',
      message: { id: 'msg_1', usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1024, output_tokens: 1 } },
    });
    // 故意把 message_start 这条 data 行拆成两半分片下发，验证跨 chunk 的行缓冲仍能正确解析
    const parts = [
      'event: message_start\n',
      startLine.slice(0, 20),
      startLine.slice(20),
      'event: content_block_start\n',
      sseLine({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      'event: content_block_delta\n',
      sseLine({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '缓存' } }),
      sseLine({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '命中' } }),
      sseLine({ type: 'content_block_stop', index: 0 }),
      'event: message_delta\n',
      sseLine({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } }),
      sseLine({ type: 'message_stop' }),
    ];
    const mock = installFetchMock(async () => streamResponse(parts));
    const deltas = [];
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: ANTHROPIC_SYSTEM,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL],
    }, undefined, text => deltas.push(text));
    assert.strictEqual(result.content, '缓存命中');
    assert.deepStrictEqual(deltas, ['缓存', '命中']);
    assert.strictEqual(result.usage.cachedTokens, 1024);
    assert.strictEqual(result.usage.inputTokens, 10 + 1024);
    assert.strictEqual(result.usage.outputTokens, 42);
    mock.restore();
  }

  // ---- 流式：message_delta 携带含缓存字段的完整 usage（合并逻辑同样得到 cachedTokens） ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } }),
      sseLine({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sseLine({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
      sseLine({ type: 'content_block_stop', index: 0 }),
      sseLine({ type: 'message_delta', usage: { input_tokens: 20, cache_read_input_tokens: 512, output_tokens: 7 } }),
      sseLine({ type: 'message_stop' }),
    ]));
    const result = await chatAI(ANTHROPIC_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] }, undefined, () => {});
    assert.strictEqual(result.content, 'ok');
    assert.strictEqual(result.usage.cachedTokens, 512);
    assert.strictEqual(result.usage.inputTokens, 20 + 512);
    assert.strictEqual(result.usage.outputTokens, 7);
    mock.restore();
  }

  // ---- 流式：无缓存字段 → 不含 cachedTokens；tool_use input_json_delta 解析保持 ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ type: 'message_start', message: { usage: { input_tokens: 30, output_tokens: 1 } } }),
      sseLine({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_page', input: {} } }),
      sseLine({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"selector":' } }),
      sseLine({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"#q"}' } }),
      sseLine({ type: 'content_block_stop', index: 0 }),
      sseLine({ type: 'message_delta', usage: { output_tokens: 9 } }),
      sseLine({ type: 'message_stop' }),
    ]));
    const result = await chatAI(ANTHROPIC_SETTINGS, { messages: [{ role: 'user', content: 'hi' }], tools: [READ_TOOL] }, undefined, () => {});
    assert.deepStrictEqual(result.toolCalls, [{ id: 'toolu_1', name: 'read_page', arguments: { selector: '#q' } }]);
    assert.deepStrictEqual(result.usage, { inputTokens: 30, outputTokens: 9 });
    assert.ok(!('cachedTokens' in result.usage));
    mock.restore();
  }
}

async function testGeminiUsage() {
  // ---- 非流式：usageMetadata.cachedContentTokenCount → cachedTokens ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      candidates: [{ content: { parts: [{ text: '你好' }, { functionCall: { name: 'wait', args: { ms: 5 } } }] } }],
      usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 40, cachedContentTokenCount: 300 },
    }));
    const result = await chatAI(GEMINI_SETTINGS, {
      system: 'S',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL],
    });
    assert.strictEqual(result.content, '你好');
    assert.strictEqual(result.toolCalls.length, 1);
    assert.strictEqual(result.toolCalls[0].name, 'wait');
    assert.deepStrictEqual(result.toolCalls[0].arguments, { ms: 5 });
    assert.deepStrictEqual(result.usage, { inputTokens: 500, outputTokens: 40, cachedTokens: 300 });
    assert.ok(mock.calls[0].url.endsWith('/models/gemini-test:generateContent'));
    assert.deepStrictEqual(mock.calls[0].body.contents, [{ role: 'user', parts: [{ text: 'hi' }] }]);
    mock.restore();
  }

  // ---- 非流式：无 cachedContentTokenCount / 为 0 时不含 cachedTokens ----
  {
    for (const usageMetadata of [
      { promptTokenCount: 500, candidatesTokenCount: 40 },
      { promptTokenCount: 500, candidatesTokenCount: 40, cachedContentTokenCount: 0 },
    ]) {
      const mock = installFetchMock(async () => jsonResponse({
        candidates: [{ content: { parts: [{ text: 'hi' }] } }],
        usageMetadata,
      }));
      const result = await chatAI(GEMINI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] });
      assert.deepStrictEqual(result.usage, { inputTokens: 500, outputTokens: 40 });
      assert.ok(!('cachedTokens' in result.usage));
      mock.restore();
    }
    // 完全没有 usageMetadata
    {
      const mock = installFetchMock(async () => jsonResponse({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }));
      const result = await chatAI(GEMINI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }] });
      assert.strictEqual(result.usage, undefined);
      mock.restore();
    }
  }

  // ---- 流式：usageMetadata.cachedContentTokenCount → cachedTokens；内容与工具调用正常 ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ candidates: [{ content: { parts: [{ text: '分段' }] } }], usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 5, cachedContentTokenCount: 300 } }),
      sseLine({ candidates: [{ content: { parts: [{ text: '回答' }] } }] }),
      sseLine({ candidates: [{ content: { parts: [{ functionCall: { name: 'wait', args: { ms: 1 } } }] } }], usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 12, cachedContentTokenCount: 300 } }),
    ]));
    const result = await chatAI(GEMINI_SETTINGS, { messages: [{ role: 'user', content: 'hi' }], tools: [WAIT_TOOL] }, undefined, () => {});
    assert.strictEqual(result.content, '分段回答');
    assert.strictEqual(result.toolCalls.length, 1);
    assert.strictEqual(result.toolCalls[0].name, 'wait');
    assert.strictEqual(result.usage.cachedTokens, 300);
    assert.strictEqual(result.usage.inputTokens, 400);
    assert.strictEqual(result.usage.outputTokens, 12);
    assert.ok(mock.calls[0].url.includes(':streamGenerateContent'));
    assert.strictEqual(mock.calls[0].url.includes('alt=sse'), true);
    mock.restore();
  }
}

async function testOllamaUsage() {
  // ---- Ollama：无缓存概念，usage 保持原样（不出现 cachedTokens） ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      message: { content: '本地回答' },
      prompt_eval_count: 88,
      eval_count: 12,
    }));
    const result = await chatAI(OLLAMA_SETTINGS, { system: 'S', messages: [{ role: 'user', content: 'hi' }] });
    assert.strictEqual(result.content, '本地回答');
    assert.deepStrictEqual(result.usage, { inputTokens: 88, outputTokens: 12 });
    assert.ok(!('cachedTokens' in result.usage));
    mock.restore();
  }
}

// ---------------------------------------------------------------------------
// 4. beforeSend 兼容
// ---------------------------------------------------------------------------

async function testBeforeSendCompat() {
  // ---- Anthropic：beforeSend 返回新 payload → cache_control 标记作用在新 system / tools 上 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    let seenView = null;
    const replacedTools = [
      { name: 'wait', description: '等待', parameters: { type: 'object', properties: {} } },
      { name: 'read_page', description: '读取页面', parameters: { type: 'object', properties: {} } },
    ];
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: '旧系统提示',
      messages: [{ role: 'user', content: 'old' }],
      tools: [READ_TOOL],
      beforeSend: view => {
        seenView = view;
        return { payload: { system: '新系统提示', messages: [{ role: 'user', content: 'new' }], tools: replacedTools } };
      },
    });
    assert.deepStrictEqual(seenView, {
      system: '旧系统提示',
      messages: [{ role: 'user', content: 'old' }],
      tools: [READ_TOOL],
    });
    assert.strictEqual(mock.calls.length, 1);
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [{ type: 'text', text: '新系统提示', cache_control: { type: 'ephemeral' } }]);
    assert.strictEqual(body.tools.length, 2);
    assert.ok(!('cache_control' in body.tools[0]));
    assert.deepStrictEqual(body.tools[1].cache_control, { type: 'ephemeral' });
    assert.deepStrictEqual(body.messages, [{ role: 'user', content: [{ type: 'text', text: 'new' }] }]);
    assert.strictEqual(result.content, 'ok');
    mock.restore();
  }

  // ---- Anthropic：beforeSend 返回 { error } → 不发请求 ----
  {
    const mock = installFetchMock();
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: ANTHROPIC_SYSTEM,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL],
      beforeSend: () => ({ error: 'blocked by egress' }),
    });
    assert.deepStrictEqual(result, { error: 'blocked by egress' });
    assert.strictEqual(mock.calls.length, 0);
    mock.restore();
  }

  // ---- Anthropic：beforeSend 返回 undefined → 原视图 + 缓存标记 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: 'S1',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      beforeSend: () => undefined,
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [{ type: 'text', text: 'S1', cache_control: { type: 'ephemeral' } }]);
    assert.strictEqual('tools' in body, false);
    assert.strictEqual(result.content, 'ok');
    mock.restore();
  }

  // ---- OpenAI：beforeSend 改写 payload 后请求体结构保持（无 cache_control / stream_options 规则不变） ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } },
    }));
    const result = await chatAI(OPENAI_SETTINGS, {
      system: 'S1',
      messages: [{ role: 'user', content: 'old' }],
      beforeSend: () => ({ payload: { system: 'S2', messages: [{ role: 'user', content: 'new' }], tools: [] } }),
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body, {
      model: 'test-model',
      stream: false,
      messages: [{ role: 'system', content: 'S2' }, { role: 'user', content: 'new' }],
    });
    assert.strictEqual(result.usage.cachedTokens, 4);
    mock.restore();
  }
}

// ---------------------------------------------------------------------------
// 5. systemCachePrefix：Anthropic 仅在稳定前缀上打缓存断点
// ---------------------------------------------------------------------------

async function testSystemCachePrefix() {
  const PREFIX = '你是海燕助手，遵守规则。\n工具使用说明：……';
  const DYNAMIC = '\n[当前页面] 标题：示例站点；时间：2027-01-01 10:00:00';
  const fullSystem = PREFIX + DYNAMIC;

  // ---- 前缀匹配：拆成两块，首块带 cache_control，第二块不带；tools 断点逻辑不变 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL, READ_TOOL],
    });
    assert.strictEqual(mock.calls.length, 1);
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [
      { type: 'text', text: PREFIX, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: DYNAMIC },
    ]);
    assert.strictEqual(body.system.length, 2);
    assert.deepStrictEqual(body.system[0].cache_control, { type: 'ephemeral' });
    assert.ok(!('cache_control' in body.system[1]), '动态尾部块不得带 cache_control');
    // 工具断点逻辑不变：仅最后一个工具带 cache_control，总断点数 ≤ 2
    assert.ok(!('cache_control' in body.tools[0]));
    assert.deepStrictEqual(body.tools[1].cache_control, { type: 'ephemeral' });
    const breakpoints = body.system.filter(block => block.cache_control).length +
      body.tools.filter(tool => tool.cache_control).length;
    assert.strictEqual(breakpoints, 2, '总断点数应为 2（system 前缀 + 最后一个工具）');
    // systemCachePrefix 不得泄漏进请求体
    assert.ok(!mock.calls[0].init.body.includes('systemCachePrefix'), '请求体不得包含 systemCachePrefix');
    assert.strictEqual('systemCachePrefix' in body, false);
    assert.strictEqual(result.content, 'ok');
    mock.restore();
  }

  // ---- 前缀等于整个 system：维持单块带标记 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    await chatAI(ANTHROPIC_SETTINGS, {
      system: PREFIX,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [{ type: 'text', text: PREFIX, cache_control: { type: 'ephemeral' } }]);
    mock.restore();
  }

  // ---- 前缀不匹配 / 前缀为空 / 未传：退回单块带标记 ----
  for (const systemCachePrefix of ['别的前缀', '', undefined, PREFIX + '不存在的后缀']) {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    await chatAI(ANTHROPIC_SETTINGS, {
      system: fullSystem,
      systemCachePrefix,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [{ type: 'text', text: fullSystem, cache_control: { type: 'ephemeral' } }]);
    assert.ok(!mock.calls[0].init.body.includes('systemCachePrefix'));
    mock.restore();
  }

  // ---- system 为空：不输出 system 字段（即使给了前缀） ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    await chatAI(ANTHROPIC_SETTINGS, {
      system: '',
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const body = mock.calls[0].body;
    assert.strictEqual('system' in body, false);
    mock.restore();
  }

  // ---- Anthropic 流式：前缀拆分同样生效 ----
  {
    const mock = installFetchMock(async () => streamResponse([
      sseLine({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }),
      sseLine({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      sseLine({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
      sseLine({ type: 'message_delta', usage: { output_tokens: 2 } }),
      sseLine({ type: 'message_stop' }),
    ]));
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
    }, undefined, () => {});
    const body = mock.calls[0].body;
    assert.strictEqual(body.stream, true);
    assert.deepStrictEqual(body.system, [
      { type: 'text', text: PREFIX, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: DYNAMIC },
    ]);
    assert.strictEqual(result.content, 'ok');
    mock.restore();
  }

  // ---- OpenAI 兼容：忽略 systemCachePrefix，body 使用完整 system 且不泄漏字段 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    await chatAI(OPENAI_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL],
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.messages[0], { role: 'system', content: fullSystem });
    assert.strictEqual('systemCachePrefix' in body, false);
    assert.strictEqual('system' in body, false);
    assert.ok(!mock.calls[0].init.body.includes('systemCachePrefix'));
    assert.ok(!mock.calls[0].init.body.includes('cache_control'));
    mock.restore();

    // 流式 OpenAI 同样忽略
    const mockStream = installFetchMock(async () => streamResponse([
      sseLine({ choices: [{ delta: { content: 'ok' } }] }),
      sseLine('[DONE]'),
    ]));
    await chatAI(OPENAI_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
    }, undefined, () => {});
    const streamBody = mockStream.calls[0].body;
    assert.deepStrictEqual(streamBody.messages[0], { role: 'system', content: fullSystem });
    assert.deepStrictEqual(streamBody.stream_options, { include_usage: true });
    assert.strictEqual('systemCachePrefix' in streamBody, false);
    assert.ok(!mockStream.calls[0].init.body.includes('systemCachePrefix'));
    mockStream.restore();
  }

  // ---- Gemini：忽略 systemCachePrefix，systemInstruction 使用完整 system 且不泄漏字段 ----
  {
    const mock = installFetchMock(async () => jsonResponse({
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
    }));
    await chatAI(GEMINI_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.systemInstruction, { parts: [{ text: fullSystem }] });
    assert.strictEqual('systemCachePrefix' in body, false);
    assert.ok(!mock.calls[0].init.body.includes('systemCachePrefix'));
    assert.ok(!mock.calls[0].init.body.includes('cache_control'));
    mock.restore();
  }

  // ---- Ollama：忽略 systemCachePrefix（system 消息仍为完整文本） ----
  {
    const mock = installFetchMock(async () => jsonResponse({ message: { content: 'ok' }, prompt_eval_count: 5, eval_count: 1 }));
    await chatAI(OLLAMA_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.messages[0], { role: 'system', content: fullSystem });
    assert.ok(!mock.calls[0].init.body.includes('systemCachePrefix'));
    mock.restore();
  }

  // ---- beforeSend：视图不含 systemCachePrefix；钩子改写 system 导致前缀失效时退回单块且不报错 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    let seenView = null;
    let seenKeys = null;
    const hookMessage = '改写后的系统提示，前缀已变化';
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [WAIT_TOOL],
      beforeSend: view => {
        seenView = view;
        seenKeys = Object.keys(view).sort();
        return { payload: { system: hookMessage, messages: view.messages, tools: view.tools } };
      },
    });
    assert.deepStrictEqual(seenKeys, ['messages', 'system', 'tools'], 'beforeSend 视图只含 system/messages/tools');
    assert.strictEqual('systemCachePrefix' in seenView, false);
    assert.strictEqual(seenView.system, fullSystem);
    assert.strictEqual(mock.calls.length, 1);
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [{ type: 'text', text: hookMessage, cache_control: { type: 'ephemeral' } }]);
    assert.ok(body.tools[0].cache_control && body.tools[0].cache_control.type === 'ephemeral');
    assert.ok(!mock.calls[0].init.body.includes('systemCachePrefix'));
    assert.strictEqual(result.content, 'ok');
    mock.restore();
  }

  // ---- beforeSend：改写后的 system 仍以前缀开头时继续拆分 ----
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    const newDynamic = ' [改写后的动态上下文]';
    const result = await chatAI(ANTHROPIC_SETTINGS, {
      system: fullSystem,
      systemCachePrefix: PREFIX,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      beforeSend: () => ({ payload: { system: PREFIX + newDynamic, messages: [{ role: 'user', content: 'hi' }], tools: [] } }),
    });
    const body = mock.calls[0].body;
    assert.deepStrictEqual(body.system, [
      { type: 'text', text: PREFIX, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: newDynamic },
    ]);
    assert.strictEqual('tools' in body, false);
    assert.strictEqual(result.content, 'ok');
    mock.restore();
  }
}

async function main() {
  const originalFetch = globalThis.fetch;
  try {
    const tests = [
      ['anthropic request shape (cache_control)', testAnthropicRequestShape],
      ['openai request shape', testOpenAIRequestShape],
      ['openai usage normalization', testOpenAIUsage],
      ['anthropic usage normalization', testAnthropicUsage],
      ['gemini usage normalization', testGeminiUsage],
      ['ollama usage unchanged', testOllamaUsage],
      ['beforeSend compatibility', testBeforeSendCompat],
      ['systemCachePrefix split (anthropic only)', testSystemCachePrefix],
    ];
    for (const [name, fn] of tests) {
      await fn();
      console.log(`  [ok] ${name}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.strictEqual(typeof globalThis.fetch, 'function', '测试结束应恢复 globalThis.fetch');
  console.log('ai-cache tests passed');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
