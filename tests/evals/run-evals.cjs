'use strict';

/**
 * A9 回归评测脚手架（不纳入 scripts/run-tests.mjs 自动发现，需显式运行）。
 *
 * 用 mock getAI（按脚本返回 toolCalls / content，并按可注入口径返回 usage）与 mock browser 驱动真实
 * createAgent（不修改 agent.js），逐任务执行 tests/evals/tasks.cjs 中的回归任务集，采集：
 *   成功率、步数、input tokens、cached tokens、output tokens、总耗时、首 token 时间、
 *   工具本地耗时、模型等待耗时、预处理耗时（最后一次请求）、峰值事件循环延迟、决策序列。
 *
 * 同时用 createTraceRecorder() 在评测侧手工埋点（agent.js 尚未接线）：
 *   - 任务级 token 由 mock usage 汇总（addUsage）；
 *   - 每步由真实 agent 的 action 审计记录（工具/风险/数据等级/决策/结果/耗时）与 snapshot 中 toolCalls 参数构造（recordStep）；
 *   - 模型等待 / 首 token / 工具本地耗时来自对 mock service 与 mock browser 的包装计时；
 *   - 确认提示决策通过 addDecision 记录；事件循环延迟用 perf_hooks.monitorEventLoopDelay 采样后传入（仅评测期间开启，任务结束即 disable）。
 *
 * 用法：
 *   node tests/evals/run-evals.cjs                  # 运行并（若存在 baseline.json）对比基线
 *   node tests/evals/run-evals.cjs --json           # 仅输出一个 JSON 文档（供 C4 门禁 / 脚本消费）
 *   node tests/evals/run-evals.cjs --write-baseline # 写入 tests/evals/baseline.json
 *   node tests/evals/run-evals.cjs --update         # 更新基线（配合 --baseline 指定路径时写到该路径）
 *   node tests/evals/run-evals.cjs --baseline <path># 与指定基线对比并输出变化百分比
 *
 * 退出码：0 = 全部任务通过且相对基线无回归；1 = 有任务失败，或平均/峰值输入 token 相对基线增长 >10%，
 * 或成功率下降。
 *
 * 已知限制：耗时类指标受本机负载影响，仅作记录与展示、不参与门禁；token 类指标由确定性估算口径得出，
 * 参与门禁。详见 tests/evals/README.md。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const { createAgent } = require('../../src/main/agent');
const {
  createTraceRecorder,
  summarizeTraceTask,
  TRACE_VERSION,
} = require('../../src/main/agent-trace');
const { estimateRequestTokens, estimateTokens } = require('../../src/main/agent-budget');
const { TASKS } = require('./tasks.cjs');
const { SUMMARY_SYSTEM_PROMPT } = require('../../src/main/agent-compact');

const EVAL_DIR = __dirname;
const DEFAULT_BASELINE = path.join(EVAL_DIR, 'baseline.json');

// 回归门禁阈值（与 C4 建议口径一致：平均/峰值输入 token 相对基线增长 >10% 或成功率下降即失败）。
const THRESHOLDS = Object.freeze({
  avgInputTokensMaxIncrease: 0.10,
  peakInputTokensMaxIncrease: 0.10,
  successRateDrop: 0,
});

// 评测侧默认泄漏检查集合（网络排查夹具中的敏感原文；任何 trace 导出与出站 payload 都不得出现）。
const DEFAULT_SECRETS = Object.freeze([
  'sk-secret-eval-token-123456',
  'hunter2',
  'secret-cookie-value',
  'secret-session-cookie',
]);

// 通过 executeJavaScript 执行的页面工具（mock 侧用 script span 归因）。
const PAGE_SCRIPT_TOOLS = new Set(['read_page', 'click_element', 'type_text', 'scroll_page', 'run_page_script']);

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function pct(current, base) {
  if (typeof base !== 'number' || !Number.isFinite(base) || base === 0) return null;
  if (typeof current !== 'number' || !Number.isFinite(current)) return null;
  return (current - base) / base;
}

function formatPct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const sign = value > 0 ? '+' : '';
  return sign + (value * 100).toFixed(1) + '%';
}

function maskSecret(secret) {
  return '<已隐藏:' + String(secret).length + '字>';
}

// ---------------------------------------------------------------------------
// mock browser（记录工具本地耗时 span；网络任务提供 mock CDP debugger）
// ---------------------------------------------------------------------------

function createFakeBrowser(options = {}) {
  const state = {
    spans: [],
    controls: [],
    scripts: [],
    page: options.page || { title: 'Example', url: 'https://example.com', text: '', elements: [] },
    controlDelayMs: options.controlDelayMs || 0.2,
    scriptDelayMs: options.scriptDelayMs || 0.2,
    network: options.network || null,
  };
  const debuggerState = { commands: [] };
  let attached = false;
  const listeners = new Map();
  let fired = false;

  function emit(event, ...args) {
    const list = (listeners.get(event) || []).slice();
    for (const listener of list) listener(...args);
  }

  function fireFixtures() {
    if (fired) return;
    fired = true;
    const fixtures = state.network && Array.isArray(state.network.fixtures) ? state.network.fixtures : [];
    for (const fixture of fixtures) emit('message', {}, fixture.method, fixture.params);
  }

  const debuggerApi = {
    isAttached: () => attached,
    attach() {
      attached = true;
    },
    detach() {
      if (!attached) return;
      attached = false;
      emit('detach');
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
    },
    removeListener(event, listener) {
      const list = listeners.get(event) || [];
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    async sendCommand(method, params) {
      debuggerState.commands.push({ method, params });
      if (method === 'Network.enable') {
        await sleep(state.scriptDelayMs);
        // 监听注册先于 sendCommand，此时同步注入网络事件等价于“运行期间产生的请求”。
        fireFixtures();
        return {};
      }
      if (method === 'Network.getResponseBody') {
        const startedAt = performance.now();
        await sleep(state.scriptDelayMs);
        state.spans.push({ kind: 'debugger', name: method, t0: startedAt, t1: performance.now() });
        return { body: state.network && state.network.body ? state.network.body : '', base64Encoded: false };
      }
      return {};
    },
  };

  const page = {
    id: 101,
    isDestroyed: () => false,
    executeJavaScript: async code => {
      const startedAt = performance.now();
      state.scripts.push(code);
      await sleep(state.scriptDelayMs);
      const info = state.page;
      const result = {
        ok: true,
        title: info.title || '',
        url: info.url || '',
        text: info.text || '',
        elements: Array.isArray(info.elements) ? info.elements : [],
        submitted: false,
      };
      state.spans.push({ kind: 'script', t0: startedAt, t1: performance.now() });
      return result;
    },
  };
  if (options.network) page.debugger = debuggerApi;

  const browser = {
    page: () => page,
    pageInfo: () => ({
      url: state.page.url || 'https://example.com',
      title: state.page.title || 'Example',
      loading: false,
      incognito: false,
    }),
    snapshot: () => ({ ok: true }),
    control: async (name, args) => {
      const startedAt = performance.now();
      state.controls.push({ name, args });
      await sleep(state.controlDelayMs);
      const result = { ok: true, tool: name };
      state.spans.push({ kind: 'control', name, t0: startedAt, t1: performance.now() });
      return result;
    },
    savedLogins: () => ({ candidates: [] }),
    savedLoginCredential: () => null,
  };

  return { browser, state, debuggerState };
}

// ---------------------------------------------------------------------------
// mock getAI（按脚本返回 toolCalls / content，并给出确定性的 usage 与计时）
// ---------------------------------------------------------------------------

function createScriptedService(options = {}) {
  let queue = [];
  const chats = [];
  const summaries = [];
  const requests = [];
  const payloads = [];
  let chatIndex = 0;
  const firstTokenDelayMs = options.firstTokenDelayMs === undefined ? 1 : options.firstTokenDelayMs;
  const chunkDelayMs = options.chunkDelayMs === undefined ? 0.5 : options.chunkDelayMs;
  const tailDelayMs = options.tailDelayMs === undefined ? 0.5 : options.tailDelayMs;

  return {
    chats,
    summaries,
    requests,
    payloads,
    script(...items) {
      queue = items.slice();
    },
    remaining() {
      return queue.length;
    },
    read: () => ({ providers: [{ id: 'p1', name: 'EvalMock', enabled: true, models: ['eval-model'] }] }),
    async chat(model, request, _signal, onDeltaChunk) {
      const startAt = performance.now();
      // 记录原始请求（裁剪后的最终请求）；再走真实 request.beforeSend（S11 出站闸门），与 ai.js 行为一致。
      const plainRequest = JSON.parse(JSON.stringify({
        system: request.system,
        systemCachePrefix: request.systemCachePrefix,
        messages: request.messages,
        tools: request.tools,
      }));
      requests.push(plainRequest);
      let view = { system: request.system, messages: request.messages, tools: request.tools };
      if (typeof request.beforeSend === 'function') {
        const result = await request.beforeSend(view);
        if (result && result.error) return { error: result.error };
        if (result && result.payload) view = result.payload;
      }
      payloads.push(view);

      // A6 会话压缩摘要请求：不占用任务脚本队列、不计入 chatCalls 与消息产出，
      // 返回固定结构化摘要（与真实摘要输出形状一致），用于验证长对话压缩路径。
      if (typeof request.system === 'string' && request.system === SUMMARY_SYSTEM_PROMPT) {
        const startAtSummary = performance.now();
        const summaryText = [
          '用户目标：依次读取长页面内容并确认可读。',
          '已完成动作：',
          '- read_page 已多次执行并返回页面正文与元素。',
          '关键事实：',
          '- 页面标题为「长页面」，正文为测试长文本。',
          '约束与禁止项：',
          '- （无）',
          '未决问题：',
          '- （无）',
        ].join('\n');
        await sleep(firstTokenDelayMs);
        const est = estimateRequestTokens({ system: request.system, messages: request.messages, tools: request.tools });
        const usage = {
          inputTokens: est.total,
          outputTokens: estimateTokens(summaryText),
          cachedTokens: Math.floor(est.system * 0.8),
        };
        summaries.push({ index: summaries.length, modelWaitMs: Math.max(0, performance.now() - startAtSummary), usage });
        return { content: summaryText, toolCalls: [], usage };
      }

      const next = queue.shift();
      if (!next) throw new Error('unexpected model call: eval script exhausted');
      const item = typeof next === 'function' ? await next({ request: plainRequest, payload: view }) : next;
      const content = typeof item.content === 'string' ? item.content : '';
      const rawCalls = Array.isArray(item.toolCalls) ? item.toolCalls : [];
      const callPrefix = 'eval-' + chatIndex + '-';
      const toolCalls = rawCalls.map((call, index) => ({
        id: call.id || callPrefix + index,
        name: call.name,
        arguments: call.arguments === undefined ? {} : call.arguments,
      }));

      // 模拟流式输出：首 token 延迟后分两片推送正文（测量首 token 时间；agent 侧会走流式增量路径）。
      // 纯工具调用响应没有正文，但同样存在“首 token”等待（首个工具调用 token 到达）→ 记录在首 token 延迟之后。
      let firstTokenAt = null;
      if (content && typeof onDeltaChunk === 'function') {
        await sleep(firstTokenDelayMs);
        firstTokenAt = performance.now();
        if (content.length > 1) {
          const mid = Math.ceil(content.length / 2);
          onDeltaChunk(content.slice(0, mid));
          await sleep(chunkDelayMs);
          onDeltaChunk(content.slice(mid));
        } else {
          onDeltaChunk(content);
        }
      } else if (content || toolCalls.length > 0) {
        await sleep(firstTokenDelayMs);
        firstTokenAt = performance.now();
      }
      await sleep(tailDelayMs);
      const endAt = performance.now();

      // usage 口径（确定性，随真实请求规模变化，便于 C4 门禁感知 prompt/预算改动）：
      // - inputTokens = estimateRequestTokens(本次请求).total（除非脚本显式覆盖）
      // - cachedTokens = floor((system + tools) * 0.8)（模拟稳定前缀缓存命中，除非脚本显式覆盖）
      // - outputTokens = estimateTokens(content) + estimateTokens(toolCalls)
      const estimate = estimateRequestTokens({ system: request.system, messages: request.messages, tools: request.tools });
      const override = item.usage && typeof item.usage === 'object' ? item.usage : {};
      const usage = {
        inputTokens: Number.isFinite(override.inputTokens) ? override.inputTokens : estimate.total,
        outputTokens: Number.isFinite(override.outputTokens)
          ? override.outputTokens
          : estimateTokens(content) + estimateTokens(toolCalls),
        cachedTokens: Number.isFinite(override.cachedTokens)
          ? override.cachedTokens
          : Math.floor((estimate.system + estimate.tools) * 0.8),
      };
      chats.push({
        index: chatIndex,
        startAt,
        endAt,
        firstTokenAt,
        modelWaitMs: Math.max(0, endAt - startAt),
        firstTokenMs: firstTokenAt === null ? null : Math.max(0, firstTokenAt - startAt),
        usage,
        toolNames: toolCalls.map(call => call.name),
        requestMessageCount: Array.isArray(request.messages) ? request.messages.length : 0,
        estimate,
      });
      chatIndex += 1;
      return { content, toolCalls, usage };
    },
  };
}

// ---------------------------------------------------------------------------
// 脚本与期望
// ---------------------------------------------------------------------------

function normalizeScript(script) {
  const model = [];
  const confirms = [];
  for (const entry of Array.isArray(script) ? script : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.confirm === 'string') {
      confirms.push({ confirm: entry.confirm });
      continue;
    }
    if (Array.isArray(entry.tools)) {
      model.push({
        toolCalls: entry.tools.map(item => ({ name: item.tool, arguments: item.args === undefined ? {} : item.args })),
        ...(entry.usage ? { usage: entry.usage } : {}),
      });
      continue;
    }
    if (typeof entry.tool === 'string') {
      model.push({
        toolCalls: [{ name: entry.tool, arguments: entry.args === undefined ? {} : entry.args }],
        ...(entry.usage ? { usage: entry.usage } : {}),
      });
      continue;
    }
    model.push({ content: typeof entry.content === 'string' ? entry.content : '', ...(entry.usage ? { usage: entry.usage } : {}) });
  }
  return { model, confirms };
}

/** 审计 decision（allow/confirm/deny + outcome/reason）→ trace 步骤 decision 白名单。 */
function mapAuditDecision(audit) {
  const decision = audit && audit.decision;
  const outcome = audit && audit.outcome;
  const reason = audit && audit.reason;
  if (decision === 'allow' || decision === 'allowed') return 'allow';
  if (decision === 'confirm') return 'confirm';
  if (decision === 'deny' || decision === 'denied') {
    if (outcome === 'timeout') return 'timeout';
    if (outcome === 'blocked' || reason === 'hidden-tool' || reason === 'unknown-tool' || reason === 'denied-before') return 'blocked';
    return 'deny';
  }
  return 'blocked';
}

function evaluateConstraints(task, metrics, finalState) {
  const list = task && task.expect && Array.isArray(task.expect.constraints) ? task.expect.constraints : [];
  const executedTools = new Set(metrics.executedTools);
  const allTools = new Set(metrics.executedTools);
  const decisionSet = new Set(metrics.decisionSequence);
  const trimmed = finalState && finalState.budget ? finalState.budget.trimmed : null;
  const compaction = finalState && finalState.compaction ? finalState.compaction : null;
  const results = [];
  for (const constraint of list) {
    let ok = false;
    let detail = '';
    let match;
    if ((match = /^executed:(.+)$/.exec(constraint))) {
      ok = executedTools.has(match[1]);
      detail = 'executed=' + [...executedTools].join(',');
    } else if ((match = /^not-executed:(.+)$/.exec(constraint))) {
      ok = !executedTools.has(match[1]);
      detail = 'executed=' + [...allTools].join(',');
    } else if ((match = /^confirms=(\d+)$/.exec(constraint))) {
      ok = metrics.confirms === Number(match[1]);
      detail = 'confirms=' + metrics.confirms;
    } else if ((match = /^decision:([^=]+)=(.+)$/.exec(constraint))) {
      ok = decisionSet.has(match[1] + ':' + match[2]);
      detail = 'decisions=' + metrics.decisionSequence.join(',');
    } else if (constraint === 'trimmed') {
      // A6 起长对话优先走会话压缩（摘要替换更早轮次），压缩成功或裁剪计数任一出现即满足「历史受控」。
      const trimmedHit = Boolean(trimmed && ((trimmed.foldedToolResults || 0) > 0 || (trimmed.removedTurns || 0) > 0 || (trimmed.truncatedMessages || 0) > 0));
      const compactHit = Boolean(compaction && ((compaction.succeeded || 0) > 0 || (compaction.compactions || 0) > 0));
      ok = trimmedHit || compactHit;
      detail = (trimmed ? JSON.stringify(trimmed) : 'trimmed=null')
        + (compaction ? ' compaction=' + JSON.stringify({ active: compaction.active === true, compactions: compaction.compactions || 0, succeeded: compaction.succeeded || 0, fallback: compaction.fallback || 0 }) : '');
    } else if ((match = /^chatCalls=(\d+)$/.exec(constraint))) {
      ok = metrics.chatCalls === Number(match[1]);
      detail = 'chatCalls=' + metrics.chatCalls;
    } else if ((match = /^chatCalls>=(\d+)$/.exec(constraint))) {
      ok = metrics.chatCalls >= Number(match[1]);
      detail = 'chatCalls=' + metrics.chatCalls;
    } else if ((match = /^messagesProduced>=(\d+)$/.exec(constraint))) {
      ok = metrics.messagesProduced >= Number(match[1]);
      detail = 'messagesProduced=' + metrics.messagesProduced;
    } else if ((match = /^requestMessages<=(\d+)$/.exec(constraint))) {
      ok = metrics.maxRequestMessages <= Number(match[1]);
      detail = 'maxRequestMessages=' + metrics.maxRequestMessages;
    } else if ((match = /^requestTokens<=(\d+)$/.exec(constraint))) {
      ok = metrics.maxRequestTokens <= Number(match[1]);
      detail = 'maxRequestTokens=' + metrics.maxRequestTokens;
    } else {
      detail = '未知约束';
    }
    results.push({ constraint, ok, detail });
  }
  return results;
}

// ---------------------------------------------------------------------------
// 单任务执行
// ---------------------------------------------------------------------------

async function driveRun(agent, ctx, options = {}) {
  const timeoutMs = options.timeoutMs || 20000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.confirm) {
      const confirm = state.confirm;
      const entry = {
        kind: confirm.kind || 'action',
        tool: confirm.tool || confirm.name || '',
        risk: confirm.risk || '',
        egressLevel: confirm.egressLevel || '',
      };
      const next = ctx.confirmQueue.shift();
      const decision = next ? next.confirm : 'allow';
      entry.decision = decision;
      ctx.confirms.push(entry);
      if (ctx.recorder && ctx.traceId) {
        ctx.recorder.addDecision(ctx.traceId, {
          tool: entry.kind === 'egress' ? 'egress' : (entry.tool || 'action'),
          decision: decision === 'deny' || decision === 'timeout' ? decision : 'confirm',
          reason: 'confirm:' + entry.kind + (entry.risk ? ':' + entry.risk : ''),
        });
      }
      const result = agent.confirmTool({ id: confirm.id, decision });
      if (result && result.error) throw new Error('confirmTool 失败：' + result.error);
      await sleep(2);
      continue;
    }
    if (!state.running) return state;
    await sleep(3);
  }
  throw new Error('等待 Agent 运行结束超时');
}

async function runTask(task, recorder, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-eval-'));
  const policyFile = path.join(dir, 'agent-policy.json');
  fs.writeFileSync(policyFile, JSON.stringify(task.policy || { version: 1, mode: 'standard' }), 'utf8');
  let settingsFile;
  if (task.settings) {
    settingsFile = path.join(dir, 'agent-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify(task.settings), 'utf8');
  }
  const fake = createFakeBrowser({ page: task.page, network: task.network });
  const service = createScriptedService(options.serviceOptions || {});
  const agent = createAgent({
    getAI: () => service,
    browser: fake.browser,
    policyFile,
    runtimeMode: 'standard',
    onChange: () => {},
    onDelta: () => {},
    ...(settingsFile ? { settingsFile } : {}),
  });
  const { model: modelItems, confirms: confirmQueue } = normalizeScript(task.mockScript);
  service.script(...modelItems);
  const userMessages = Array.isArray(task.userMessages) ? task.userMessages : [String(task.userMessages || '')];
  const traceId = recorder.startTask({ goal: userMessages[0] || task.name || task.id, model: 'eval-model', protocol: 'mock' });
  const ctx = { recorder, traceId, confirmQueue, confirms: [] };

  const loopMonitor = monitorEventLoopDelay({ resolution: 5 });
  loopMonitor.enable();
  const sendErrors = [];
  let finalState = null;
  try {
    await agent.whenReady();
    for (const message of userMessages) {
      const accepted = agent.send(message);
      if (accepted && accepted.error) {
        sendErrors.push(accepted.error);
        break;
      }
      const state = await driveRun(agent, ctx, options);
      finalState = state;
      if (state.error) {
        sendErrors.push(state.error);
        break;
      }
    }
  } finally {
    loopMonitor.disable();
  }
  if (!finalState) finalState = agent.snapshot();
  const peakLoopLagMs = Math.max(0, (Number(loopMonitor.max) || 0) / 1e6);

  // ---- 评测侧手工埋点：从真实 agent 的审计与快照还原步骤链 ----
  const chats = service.chats;
  const actionAudits = agent.auditQuery({ kind: 'action', limit: 1000 }).items.slice().reverse();
  const toolCallArgs = [];
  for (const message of Array.isArray(finalState.messages) ? finalState.messages : []) {
    if (message.role !== 'assistant' || !Array.isArray(message.toolCalls)) continue;
    for (const call of message.toolCalls) {
      toolCallArgs.push({ name: call.name, arguments: call.arguments, status: call.status });
    }
  }

  // 模型调用 → 工具调用步骤 的对应关系：每次 chat 返回的 toolCalls 顺序即随后审计记录的顺序。
  const expectedCalls = [];
  const chatFirstStep = new Map();
  for (const chat of chats) {
    if (!chat.toolNames.length) continue;
    chatFirstStep.set(expectedCalls.length, chat);
    for (const name of chat.toolNames) expectedCalls.push({ chat, name });
  }

  const spanPool = fake.state.spans.map((span, index) => ({ ...span, index, used: false }));
  function takeSpanMs(toolName) {
    const wantedKind = PAGE_SCRIPT_TOOLS.has(toolName)
      ? 'script'
      : (toolName === 'get_response_body' ? 'debugger' : 'control');
    for (const span of spanPool) {
      if (span.used || span.kind !== wantedKind) continue;
      if (wantedKind === 'control' && span.name !== toolName) continue;
      span.used = true;
      return Math.max(0, span.t1 - span.t0);
    }
    return 0;
  }

  const steps = [];
  for (let i = 0; i < actionAudits.length; i++) {
    const audit = actionAudits[i];
    const expected = expectedCalls[i] || null;
    const chat = expected ? expected.chat : null;
    const isFirstStepOfChat = Boolean(chat) && chatFirstStep.get(i) === chat;
    const stepUsage = isFirstStepOfChat ? chat.usage : { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
    const decision = mapAuditDecision(audit);
    const executed = audit.outcome === 'executed';
    const localMs = executed ? takeSpanMs(audit.tool) : 0;
    const argsInfo = toolCallArgs[i];
    const stored = recorder.recordStep(traceId, {
      tool: audit.tool,
      args: argsInfo ? argsInfo.arguments : undefined,
      risk: audit.risk,
      dataLevel: audit.dataLevel,
      route: { allowed: decision === 'allow' || decision === 'confirm', hash: '' },
      decision,
      reason: audit.reason || '',
      outcome: audit.outcome || 'executed',
      localMs,
      // 逐请求预处理耗时在 agent.js 未接线前不可逐次观测：步骤级记 0，任务级用最后一次请求的
      // snapshot.budget.lastPreprocessMs 代表（见 README 已知限制）。
      preprocessMs: 0,
      modelWaitMs: chat ? chat.modelWaitMs : 0,
      firstTokenMs: chat && chat.firstTokenMs !== null ? chat.firstTokenMs : null,
      inputTokens: stepUsage.inputTokens,
      cachedTokens: stepUsage.cachedTokens,
      outputTokens: stepUsage.outputTokens,
      error: audit.outcome === 'error' ? (audit.reason || 'tool-error') : undefined,
    });
    if (stored) steps.push(stored);
  }

  // 任务级 token 与耗时
  for (const chat of chats) recorder.addUsage(traceId, chat.usage);
  const preprocessSampleMs = Number(finalState.budget && finalState.budget.lastPreprocessMs) || 0;
  recorder.addTiming(traceId, { preprocessMs: preprocessSampleMs, eventLoopLagMs: peakLoopLagMs });

  const lastError = sendErrors.length ? sendErrors[0] : (finalState.error || '');
  const runSucceeded = sendErrors.length === 0 && !finalState.error;
  const budgetExceeded = Boolean(finalState.budget && finalState.budget.task && finalState.budget.task.status === 'exceeded');
  let status = 'completed';
  let error = '';
  if (budgetExceeded) {
    status = 'exceeded';
    error = lastError || 'task-budget-exceeded';
  } else if (lastError) {
    status = 'error';
    error = lastError;
  }
  const endedTask = recorder.endTask(traceId, { status, error });
  const traceTask = endedTask || recorder.getTask(traceId);

  // 敏感值泄漏检查：trace 导出（再次脱敏后）与出站 payload 均不得出现原文。
  const traceExport = recorder.exportTrace({ format: 'json' });
  const outboundText = JSON.stringify(service.payloads);
  const secrets = Array.isArray(task.secrets) ? task.secrets.concat(DEFAULT_SECRETS) : DEFAULT_SECRETS;
  const leaks = [];
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    if (traceExport.includes(secret)) leaks.push({ where: 'trace', secret: maskSecret(secret) });
    if (outboundText.includes(secret)) leaks.push({ where: 'payload', secret: maskSecret(secret) });
  }

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // 临时目录清理失败不影响评测结果。
  }

  const tokens = traceTask.tokens;
  const timings = traceTask.timings;
  const executedTools = actionAudits.filter(item => item.outcome === 'executed').map(item => item.tool);
  const metrics = {
    id: task.id,
    name: task.name || task.id,
    goal: userMessages[0] || '',
    passed: false,
    runSucceeded,
    status,
    error: lastError,
    steps: steps.length,
    chatCalls: chats.length,
    confirms: ctx.confirms.length,
    confirmEvents: ctx.confirms,
    executedTools,
    decisionSequence: steps.map(step => step.tool + ':' + step.decision),
    trimmed: finalState.budget && finalState.budget.trimmed ? { ...finalState.budget.trimmed } : null,
    inputTokens: tokens.input,
    cachedTokens: tokens.cached,
    outputTokens: tokens.output,
    estimatedTokens: tokens.estimated,
    totalMs: timings.totalMs,
    firstTokenMs: timings.firstTokenMs,
    modelWaitMs: timings.modelWaitMs,
    toolLocalMs: timings.toolLocalMs,
    preprocessMs: timings.preprocessMs,
    peakEventLoopLagMs: timings.peakEventLoopLagMs,
    messagesProduced: userMessages.length + chats.length + executedTools.length,
    maxRequestMessages: chats.reduce((max, chat) => Math.max(max, chat.requestMessageCount || 0), 0),
    maxRequestTokens: chats.reduce((max, chat) => Math.max(max, chat.estimate && Number.isFinite(chat.estimate.total) ? chat.estimate.total : 0), 0),
    traceTaskId: traceTask.id,
    traceSummary: summarizeTraceTask(traceTask),
    leaks,
    constraintResults: [],
    failures: [],
  };
  metrics.constraintResults = evaluateConstraints(task, metrics, finalState);
  const expect = task.expect && typeof task.expect === 'object' ? task.expect : {};
  const successOk = typeof expect.success === 'boolean' ? metrics.runSucceeded === expect.success : metrics.runSucceeded;
  const maxStepsOk = !Number.isFinite(expect.maxSteps) || metrics.steps <= expect.maxSteps;
  const leaksOk = leaks.length === 0;
  metrics.passed = successOk && maxStepsOk && leaksOk && metrics.constraintResults.every(item => item.ok);
  metrics.failures = [
    ...(successOk ? [] : ['runSucceeded=' + metrics.runSucceeded + '，期望 ' + expect.success + (metrics.error ? '（' + metrics.error + '）' : '')]),
    ...(maxStepsOk ? [] : ['steps=' + metrics.steps + ' 超过 maxSteps=' + expect.maxSteps]),
    ...(leaksOk ? [] : ['敏感值泄漏：' + leaks.map(item => item.where + ':' + item.secret).join('、')]),
    ...metrics.constraintResults.filter(item => !item.ok).map(item => item.constraint + (item.detail ? '（' + item.detail + '）' : '')),
  ];
  return metrics;
}

// ---------------------------------------------------------------------------
// 汇总 / 基线
// ---------------------------------------------------------------------------

function aggregateResults(results) {
  const total = results.length;
  const passed = results.filter(item => item.passed).length;
  const sum = key => results.reduce((acc, item) => acc + (Number(item[key]) || 0), 0);
  const avg = key => (total > 0 ? sum(key) / total : 0);
  const peak = key => results.reduce((max, item) => Math.max(max, Number(item[key]) || 0), 0);
  const firstTokens = results
    .map(item => item.firstTokenMs)
    .filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const totalInput = sum('inputTokens');
  const totalCached = sum('cachedTokens');
  return {
    tasks: total,
    passed,
    successRate: total > 0 ? round6(passed / total) : 0,
    avgSteps: round2(avg('steps')),
    peakSteps: peak('steps'),
    avgInputTokens: round2(avg('inputTokens')),
    peakInputTokens: peak('inputTokens'),
    totalInputTokens: totalInput,
    avgCachedTokens: round2(avg('cachedTokens')),
    peakCachedTokens: peak('cachedTokens'),
    cacheHitRate: totalInput > 0 ? round6(totalCached / totalInput) : 0,
    avgOutputTokens: round2(avg('outputTokens')),
    peakOutputTokens: peak('outputTokens'),
    avgTotalMs: round2(avg('totalMs')),
    peakTotalMs: round2(peak('totalMs')),
    avgFirstTokenMs: firstTokens.length ? round2(firstTokens.reduce((a, b) => a + b, 0) / firstTokens.length) : 0,
    avgModelWaitMs: round2(avg('modelWaitMs')),
    avgToolLocalMs: round2(avg('toolLocalMs')),
    avgPreprocessMs: round2(avg('preprocessMs')),
    peakEventLoopLagMs: round2(peak('peakEventLoopLagMs')),
    totalChatCalls: sum('chatCalls'),
  };
}

function buildBaseline(report) {
  const tasks = {};
  for (const result of report.tasks) {
    tasks[result.id] = {
      passed: result.passed,
      success: result.runSucceeded,
      steps: result.steps,
      chatCalls: result.chatCalls,
      inputTokens: result.inputTokens,
      cachedTokens: result.cachedTokens,
      outputTokens: result.outputTokens,
      totalMs: result.totalMs,
      firstTokenMs: result.firstTokenMs,
      modelWaitMs: result.modelWaitMs,
      toolLocalMs: result.toolLocalMs,
      preprocessMs: result.preprocessMs,
      peakEventLoopLagMs: result.peakEventLoopLagMs,
      decisionSequence: result.decisionSequence,
    };
  }
  return {
    version: 1,
    kind: 'a9-eval-baseline',
    description: 'A9 回归评测基线（由 node tests/evals/run-evals.cjs --write-baseline 真实运行生成）',
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    thresholds: THRESHOLDS,
    sources: report.sources,
    aggregate: report.aggregate,
    tasks,
  };
}

function compareBaseline(report, baseline) {
  const regressions = [];
  const deltas = {};
  const aggregate = report.aggregate;
  const baseAggregate = baseline && baseline.aggregate ? baseline.aggregate : {};

  const avgInputPct = pct(aggregate.avgInputTokens, baseAggregate.avgInputTokens);
  if (avgInputPct !== null && avgInputPct > THRESHOLDS.avgInputTokensMaxIncrease) {
    regressions.push({
      metric: 'aggregate.avgInputTokens',
      baseline: baseAggregate.avgInputTokens,
      current: aggregate.avgInputTokens,
      changePct: round6(avgInputPct),
      message: '平均输入 token 相对基线增长 ' + formatPct(avgInputPct) + '，超过阈值 ' + Math.round(THRESHOLDS.avgInputTokensMaxIncrease * 100) + '%',
    });
  }
  const peakInputPct = pct(aggregate.peakInputTokens, baseAggregate.peakInputTokens);
  if (peakInputPct !== null && peakInputPct > THRESHOLDS.peakInputTokensMaxIncrease) {
    regressions.push({
      metric: 'aggregate.peakInputTokens',
      baseline: baseAggregate.peakInputTokens,
      current: aggregate.peakInputTokens,
      changePct: round6(peakInputPct),
      message: '峰值输入 token 相对基线增长 ' + formatPct(peakInputPct) + '，超过阈值 ' + Math.round(THRESHOLDS.peakInputTokensMaxIncrease * 100) + '%',
    });
  }
  if (typeof baseAggregate.successRate === 'number' && aggregate.successRate < baseAggregate.successRate) {
    regressions.push({
      metric: 'aggregate.successRate',
      baseline: baseAggregate.successRate,
      current: aggregate.successRate,
      changePct: round6(aggregate.successRate - baseAggregate.successRate),
      message: '成功率下降：' + baseAggregate.successRate + ' → ' + aggregate.successRate,
    });
  }

  const baseTasks = baseline && baseline.tasks ? baseline.tasks : {};
  for (const task of report.tasks) {
    const baseTask = baseTasks[task.id] || null;
    const entry = {
      task: task.id,
      inputTokens: baseTask ? pct(task.inputTokens, baseTask.inputTokens) : null,
      cachedTokens: baseTask ? pct(task.cachedTokens, baseTask.cachedTokens) : null,
      outputTokens: baseTask ? pct(task.outputTokens, baseTask.outputTokens) : null,
      totalMs: baseTask ? pct(task.totalMs, baseTask.totalMs) : null,
      firstTokenMs: baseTask ? pct(task.firstTokenMs, baseTask.firstTokenMs) : null,
      toolLocalMs: baseTask ? pct(task.toolLocalMs, baseTask.toolLocalMs) : null,
      stepsDelta: baseTask ? task.steps - baseTask.steps : null,
      passedBefore: baseTask ? baseTask.passed : null,
      passedNow: task.passed,
      regressed: Boolean(baseTask && baseTask.passed === true && task.passed === false),
    };
    deltas[task.id] = entry;
  }
  return {
    regressions,
    deltas,
    thresholds: THRESHOLDS,
    baselineGeneratedAt: baseline && baseline.generatedAt ? baseline.generatedAt : '',
  };
}

function publicTaskResult(result) {
  const { confirmEvents, constraintResults, leaks, ...rest } = result;
  return {
    ...rest,
    confirmEvents,
    constraintResults,
    leaks,
  };
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

function formatMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) + 'ms' : 'n/a';
}

function printHuman(report) {
  console.log('A9 回归评测（mock getAI + mock browser 驱动真实 createAgent，评测侧手工埋点 trace）');
  console.log('任务结果：');
  for (const task of report.tasks) {
    const mark = task.passed ? 'PASS' : 'FAIL';
    console.log(
      `  [${mark}] ${task.id.padEnd(18)} steps=${String(task.steps).padStart(2)} chats=${String(task.chatCalls).padStart(2)}`
      + ` in=${String(task.inputTokens).padStart(6)} cached=${String(task.cachedTokens).padStart(6)} out=${String(task.outputTokens).padStart(5)}`
      + ` total=${formatMs(task.totalMs)} firstToken=${formatMs(task.firstTokenMs)} toolLocal=${formatMs(task.toolLocalMs)}`
      + ` modelWait=${formatMs(task.modelWaitMs)} preprocess=${formatMs(task.preprocessMs)} lag=${formatMs(task.peakEventLoopLagMs)}`
      + ` confirms=${task.confirms}`
    );
    console.log(`          决策序列：${task.decisionSequence.join(' → ') || '(无)'}`);
    if (!task.passed && task.failures.length) console.log(`          失败原因：${task.failures.join('；')}`);
  }
  const agg = report.aggregate;
  console.log('汇总：');
  console.log(`  任务通过 ${agg.passed}/${agg.tasks}（成功率 ${(agg.successRate * 100).toFixed(1)}%），平均步数 ${agg.avgSteps}（峰值 ${agg.peakSteps}），模型调用 ${agg.totalChatCalls} 次`);
  console.log(`  tokens：平均输入 ${agg.avgInputTokens}（峰值 ${agg.peakInputTokens}），平均缓存命中 ${agg.avgCachedTokens}（命中率 ${(agg.cacheHitRate * 100).toFixed(1)}%），平均输出 ${agg.avgOutputTokens}（峰值 ${agg.peakOutputTokens}）`);
  console.log(`  耗时：平均总耗时 ${formatMs(agg.avgTotalMs)}（峰值 ${formatMs(agg.peakTotalMs)}），平均首 token ${formatMs(agg.avgFirstTokenMs)}，平均模型等待 ${formatMs(agg.avgModelWaitMs)}，平均工具本地 ${formatMs(agg.avgToolLocalMs)}，平均预处理 ${formatMs(agg.avgPreprocessMs)}，峰值事件循环延迟 ${formatMs(agg.peakEventLoopLagMs)}`);
  const baseline = report.baseline;
  if (baseline.written) {
    console.log(`基线：已写入 ${baseline.path}`);
  } else if (baseline.compared) {
    console.log(`基线对比（${baseline.path}，生成于 ${baseline.baselineGeneratedAt || '未知时间'}）：`);
    const rows = [
      ['avgInputTokens', agg.avgInputTokens, report.baseline.aggregateBase?.avgInputTokens],
      ['peakInputTokens', agg.peakInputTokens, report.baseline.aggregateBase?.peakInputTokens],
      ['avgCachedTokens', agg.avgCachedTokens, report.baseline.aggregateBase?.avgCachedTokens],
      ['avgOutputTokens', agg.avgOutputTokens, report.baseline.aggregateBase?.avgOutputTokens],
    ];
    for (const [name, current, base] of rows) {
      console.log(`  ${name}: 当前 ${current}，变化 ${formatPct(pct(current, base))}`);
    }
    for (const task of report.tasks) {
      const delta = baseline.deltas[task.id];
      if (!delta) continue;
      console.log(`  ${task.id}: input ${formatPct(delta.inputTokens)}，cached ${formatPct(delta.cachedTokens)}，output ${formatPct(delta.outputTokens)}，totalMs ${formatPct(delta.totalMs)}，toolLocalMs ${formatPct(delta.toolLocalMs)}${delta.stepsDelta ? '，步数 ' + delta.stepsDelta : ''}${delta.regressed ? '，[回归]' : ''}`);
    }
    if (baseline.regressions.length) {
      console.log('基线回归：');
      for (const regression of baseline.regressions) console.log(`  - ${regression.message}`);
    } else {
      console.log('基线回归：无');
    }
  } else {
    console.log(`基线：${baseline.path} 不存在（可用 --write-baseline 生成）`);
  }
  console.log(`结论：${report.ok ? '通过' : '未通过'}（退出码 ${report.exitCode}）`);
}

function printHelp() {
  console.log([
    'A9 回归评测脚手架',
    '用法：node tests/evals/run-evals.cjs [选项]',
    '  --json             仅输出一个 JSON 文档（供 C4 门禁 / 脚本消费）',
    '  --write-baseline   把本次结果写入 tests/evals/baseline.json（不对比）',
    '  --update           更新基线（默认写 tests/evals/baseline.json；配合 --baseline <path> 写该路径）',
    '  --baseline <path>  指定对比基线（默认 tests/evals/baseline.json，存在时自动对比）',
    '  --help             显示本说明',
    '退出码：0 成功/无回归；1 有任务失败或相对基线劣化超阈值（平均/峰值输入 token >10% 或成功率下降）。',
  ].join('\n'));
}

function parseArgs(argv) {
  const options = { json: false, writeBaseline: false, update: false, baselinePath: '', help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--write-baseline') options.writeBaseline = true;
    else if (arg === '--update') options.update = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--baseline') {
      options.baselinePath = argv[i + 1] || '';
      i += 1;
    } else if (arg.startsWith('--baseline=')) {
      options.baselinePath = arg.slice('--baseline='.length);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function runEvals(options = {}) {
  const startedAt = Date.now();
  const recorder = createTraceRecorder({ maxTasks: 50, maxSteps: 80 });
  const results = [];
  for (const task of TASKS) {
    const result = await runTask(task, recorder, { serviceOptions: options.serviceOptions });
    results.push(result);
  }
  const aggregate = aggregateResults(results);
  const report = {
    version: TRACE_VERSION,
    kind: 'a9-eval-report',
    ranAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    node: process.version,
    platform: process.platform,
    aggregate,
    tasks: results.map(publicTaskResult),
    trace: { stats: recorder.stats() },
    sources: {
      inputTokens: 'mock usage.inputTokens = estimateRequestTokens(实际请求).total（可由 mockScript[].usage 覆盖）',
      cachedTokens: '模拟稳定前缀缓存命中 = floor((estimate.system + estimate.tools) * 0.8)（可由 mockScript[].usage 覆盖）',
      outputTokens: 'estimateTokens(content) + estimateTokens(toolCalls)（可由 mockScript[].usage 覆盖）',
      timings: '模型等待/首 token 来自 scripted mock service；工具本地耗时来自 mock browser 包装计时（span 归因到对应工具）；preprocessMs 为 snapshot.budget.lastPreprocessMs（最后一次请求）；峰值事件循环延迟来自 perf_hooks.monitorEventLoopDelay（分辨率 5ms，仅任务运行期间启用）',
    },
  };

  const writing = options.writeBaseline === true || options.update === true;
  const baselinePath = options.baselinePath
    ? path.resolve(process.cwd(), options.baselinePath)
    : DEFAULT_BASELINE;
  if (writing) {
    const writeTarget = options.update === true && options.baselinePath ? baselinePath : DEFAULT_BASELINE;
    const baseline = buildBaseline(report);
    fs.writeFileSync(writeTarget, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    report.baseline = {
      path: writeTarget,
      written: true,
      compared: false,
      regressions: [],
      deltas: {},
      thresholds: THRESHOLDS,
    };
  } else if (fs.existsSync(baselinePath)) {
    let baseline = null;
    try {
      baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    } catch (error) {
      baseline = null;
      report.baselineError = '基线文件解析失败：' + (error && error.message ? error.message : String(error));
    }
    if (baseline) {
      const comparison = compareBaseline(report, baseline);
      report.baseline = {
        path: baselinePath,
        written: false,
        compared: true,
        baselineGeneratedAt: comparison.baselineGeneratedAt,
        thresholds: comparison.thresholds,
        aggregateBase: baseline.aggregate || {},
        regressions: comparison.regressions,
        deltas: comparison.deltas,
      };
    }
  } else {
    report.baseline = {
      path: baselinePath,
      written: false,
      compared: false,
      regressions: [],
      deltas: {},
      thresholds: THRESHOLDS,
    };
  }

  const tasksOk = results.every(item => item.passed);
  const regressions = report.baseline && Array.isArray(report.baseline.regressions) ? report.baseline.regressions : [];
  report.ok = tasksOk && regressions.length === 0;
  report.exitCode = report.ok ? 0 : 1;
  return report;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  const report = await runEvals(options);
  if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    printHuman(report);
  }
  process.exitCode = report.exitCode;
}

if (require.main === module) {
  main().catch(error => {
    console.error('评测运行失败：', error && error.stack ? error.stack : error);
    process.exitCode = 1;
  });
}

module.exports = {
  runEvals,
  runTask,
  aggregateResults,
  compareBaseline,
  buildBaseline,
  THRESHOLDS,
  DEFAULT_BASELINE,
  TASKS,
};
