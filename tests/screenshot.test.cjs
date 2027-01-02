'use strict';

// A5 视觉能力（截图 + 视觉模型输入）单测（纯 Node，不依赖 Electron）：
//   1) capture_screenshot 元数据与 TOOLS 一一对应（44 个工具）；
//   2) 截图压缩/降采样纯逻辑（注入假 nativeImage）：视口 ≤300KB、超大图自动降采样、分片让出事件循环；
//   3) Agent 主链路：工具执行、结果只含元信息 + artifactId、外发闸门（strict/standard/deny）、脱敏降级为文本、
//      无视觉模型自动降级不报错、默认不自动附图、审计与落盘不含 base64、artifact 只存元信息；
//   4) ai.js 四协议图像内容块映射 + 纯文本请求体形状不变 + supportsVision 表驱动；
//   5) agent-egress：图像块扫描不崩溃/不误脱敏、redacted 无图像无 base64、raw 保留图像、classifyL2 计 screenshot；
//   6) 预算估算：图像块按固定估值计，不被 base64 长度放大。
//
// 运行：node tests/screenshot.test.cjs

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgent } = require('../src/main/agent');
const { chatAI, supportsVision } = require('../src/main/ai');
const { TOOL_NAMES, TOOL_META, READONLY_TOOL_NAMES } = require('../src/shared/agent-tool-meta');
const { PERF_BUDGET } = require('../src/shared/agent-perf-budget');
const {
  MAX_SCREENSHOT_BYTES, DEFAULT_MAX_EDGE, planDownscale, compressImage, captureScreenshot, parseDataUrl, toDataUrl,
} = require('../src/main/agent-screenshot');
const {
  scanPayload, classifyL2, planEgress, EGRESS_IMAGE_OMITTED_TEXT, EGRESS_CONFIRM_DENIED_MESSAGE,
} = require('../src/main/agent-egress');
const { estimateRequestTokens } = require('../src/main/agent-budget');
const { t } = require('../src/main/i18n');

const PAGE_URL = 'https://example.com/dashboard';
// 1x1 PNG（真实可解码的最小 PNG），作为 mock 浏览器返回的截图。
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PALETTE = {};

const tempDirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-agent-screenshot-'));
  tempDirs.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
}
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function section(name) {
  console.log('\n=== ' + name);
}
function ok(name) {
  console.log('  [ok] ' + name);
}

// ---------------------------------------------------------------------------
// 1. 元数据
// ---------------------------------------------------------------------------

function testMetadata() {
  section('元数据与工具表');
  assert.strictEqual(TOOL_NAMES.length, 44);
  assert.ok(TOOL_NAMES.includes('capture_screenshot'));
  const meta = TOOL_META.capture_screenshot;
  assert.strictEqual(meta.name, 'capture_screenshot');
  assert.strictEqual(meta.group, 'read');
  assert.strictEqual(meta.risk, 'R1');
  assert.strictEqual(meta.dataLevel, 'L2');
  assert.strictEqual(meta.sideEffects, 'read');
  assert.strictEqual(meta.alwaysConfirm, false);
  assert.strictEqual(meta.persistable, false);
  assert.deepStrictEqual(meta.reads, ['page:screenshot']);
  // R1 只读工具：只读运行模式可用（真正能否外发仍由 L2 外发闸门决定）。
  assert.ok(READONLY_TOOL_NAMES.includes('capture_screenshot'));
  // agent-tools.js（P3 按需加载的工具表）必须同步包含该工具定义，agent.js 必须保留 runTool 分支。
  const toolsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'agent-tools.js'), 'utf8');
  assert.ok(/name: 'capture_screenshot'/.test(toolsSource), 'agent-tools.js TOOLS 缺少 capture_screenshot');
  const agentSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'agent.js'), 'utf8');
  assert.ok(/case 'capture_screenshot':/.test(agentSource), 'agent.js runTool 缺少 capture_screenshot 分支');
  // i18n 文案
  assert.ok(t('agent.tool.capture_screenshot'));
  ok('capture_screenshot 元数据（R1 / L2 / read 组）与工具表 44 项一致');
}

// ---------------------------------------------------------------------------
// 2. 压缩/降采样纯逻辑（假 nativeImage）
// ---------------------------------------------------------------------------

// 假 nativeImage：按 width*height*quality/100 估算 JPEG 字节数；记录调用次数，验证编码分布在多个事件循环片里。
function makeFakeNativeImage(options = {}) {
  const stats = { decoded: 0, resized: 0, encodes: 0, order: [] };
  const format = options.format || ((width, height, quality) => Math.round(width * height * quality / 100));
  function makeImage(width, height) {
    return {
      getSize: () => ({ width, height }),
      resize({ width: w, height: h }) {
        stats.resized += 1;
        stats.order.push('resize');
        return makeImage(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
      },
      toJPEG(quality) {
        stats.encodes += 1;
        stats.order.push('encode');
        const bytes = Math.max(1, format(width, height, quality));
        return Buffer.alloc(bytes, 0x4a);
      },
    };
  }
  return {
    stats,
    nativeImage: {
      createFromBuffer(buffer) {
        stats.decoded += 1;
        if (!Buffer.isBuffer(buffer) || !buffer.length || options.invalid) return makeImage(0, 0);
        const size = options.size || { width: 1920, height: 1080 };
        return makeImage(size.width, size.height);
      },
    },
  };
}

async function testCompressLogic() {
  section('压缩 / 降采样（假 nativeImage）');
  // planDownscale：宽度 ≤ maxEdge、高度 ≤ 4×maxEdge、总像素 ≤ maxEdge²，等比只缩不放
  assert.deepStrictEqual(planDownscale(1920, 1080, 1280), { width: 1280, height: 720, scale: 1280 / 1920, resized: true });
  assert.deepStrictEqual(planDownscale(800, 600, 1280), { width: 800, height: 600, scale: 1, resized: false });
  assert.deepStrictEqual(planDownscale(100, 4000, 1280), { width: 100, height: 4000, scale: 1, resized: false });
  assert.deepStrictEqual(planDownscale(0, 0, 1280), { width: 0, height: 0, scale: 1, resized: false });
  assert.deepStrictEqual(planDownscale(-5, 10, 1280), { width: 0, height: 10, scale: 1, resized: false });
  {
    // 整页长图 1280x6000：按总像素预算等比缩小（宽度保持可辨识，不被压成一条）
    const tall = planDownscale(1280, 6000, 1280);
    assert.strictEqual(tall.resized, true);
    assert.ok(tall.width <= 1280 && tall.height <= 5120);
    assert.ok(tall.width * tall.height <= 1280 * 1280 + 1280, `总像素 ${tall.width * tall.height} 应 ≤ 1280²`);
    assert.ok(Math.abs(tall.width / tall.height - 1280 / 6000) < 0.01, '保持宽高比');
    assert.ok(tall.width >= 500, '宽度保持可辨识（≥500px）');
    console.log(`  [info] 整页长图 1280x6000 → ${tall.width}x${tall.height}`);
  }
  ok('planDownscale：等比缩放 / 宽度≤1280 / 高度≤5120 / 总像素≤1280² / 不放大 / 非法输入安全');

  assert.strictEqual(MAX_SCREENSHOT_BYTES, 300 * 1024);
  assert.strictEqual(MAX_SCREENSHOT_BYTES, PERF_BUDGET.screenshot.maxBytes);
  assert.strictEqual(DEFAULT_MAX_EDGE, 1280);

  // 无 nativeImage → 返回 error 而不是抛异常
  const missing = await compressImage(Buffer.alloc(1024, 1), {});
  assert.deepStrictEqual(missing, { error: 'screenshot-unavailable' });
  ok('无 Electron nativeImage 时安全返回 error');

  // 视口截图：1920x1080 → 降采样到 1280x720，q80 即 ≤300KB
  {
    const fake = makeFakeNativeImage({ size: { width: 1920, height: 1080 }, format: (w, h, q) => (q >= 80 ? 120000 : 90000) });
    const result = await compressImage(Buffer.alloc(900 * 1024, 7), { nativeImage: fake.nativeImage });
    assert.ok(!result.error, JSON.stringify(result));
    assert.strictEqual(result.width, 1280);
    assert.strictEqual(result.height, 720);
    assert.strictEqual(result.bytes, 120000);
    assert.strictEqual(result.quality, 80);
    assert.strictEqual(result.withinBudget, true);
    assert.strictEqual(result.resized, true);
    assert.strictEqual(result.mimeType, 'image/jpeg');
    assert.strictEqual(Buffer.from(result.base64, 'base64').length, 120000);
    assert.strictEqual(result.sourceBytes, 900 * 1024);
    assert.strictEqual(result.sourceWidth, 1920);
    assert.deepStrictEqual(parseDataUrl(toDataUrl(result.mimeType, result.base64)).data, result.base64);
    ok('视口截图 1920x1080 → 1280x720 JPEG q80，120000B ≤ 300KB');
  }

  // 整页/超大图：质量到下限仍超限 → 自动按 0.8 比例继续降采样直到 ≤300KB
  {
    const fake = makeFakeNativeImage({ size: { width: 4000, height: 3000 } });
    const started = Date.now();
    const result = await compressImage(Buffer.alloc(1024 * 1024, 9), { nativeImage: fake.nativeImage });
    const elapsed = Date.now() - started;
    assert.ok(!result.error, JSON.stringify(result));
    assert.ok(result.bytes <= MAX_SCREENSHOT_BYTES, `压缩后 ${result.bytes}B 应 ≤ ${MAX_SCREENSHOT_BYTES}B`);
    assert.strictEqual(result.withinBudget, true);
    assert.ok(result.width < 1280 && result.height < 960, '应在降到 1280 后继续降采样');
    assert.ok(result.rounds > 5, '应尝试多档质量/多轮降采样');
    assert.ok(result.resized);
    assert.ok(elapsed < PERF_BUDGET.screenshot.p95Ms, `假编码耗时 ${elapsed}ms 应 < ${PERF_BUDGET.screenshot.p95Ms}ms`);
    ok(`超大图（4000x3000 / 1MB 伪 PNG）自动降采样至 ${result.width}x${result.height} q${result.quality}，${result.bytes}B（${result.rounds} 次编码，${elapsed}ms）`);
  }

  // 不阻塞：编码步骤被 setImmediate 切片，期间其它事件可以穿插执行
  {
    const fake = makeFakeNativeImage({ size: { width: 1600, height: 1200 }, format: () => 500000 });
    let encodesAtTick = -1;
    const promise = compressImage(Buffer.alloc(4096, 3), { nativeImage: fake.nativeImage, maxBytes: 1000, maxEdge: 400 });
    setImmediate(() => { encodesAtTick = fake.stats.encodes; });
    const result = await promise;
    assert.ok(!result.error, JSON.stringify(result));
    assert.ok(result.bytes > 1000, '极端上限下仍返回最小结果（并标记 withinBudget=false）');
    assert.strictEqual(result.withinBudget, false);
    assert.ok(encodesAtTick >= 0, '外部 setImmediate 应被执行');
    assert.ok(fake.stats.encodes > 1, '应进行多次编码尝试');
    assert.ok(encodesAtTick < fake.stats.encodes, `外部 tick 时已完成 ${encodesAtTick} 次编码，总编码 ${fake.stats.encodes} 次：编码被分片让出事件循环`);
    ok(`压缩分片让出事件循环（外部 setImmediate 在第 ${encodesAtTick + 1} 次编码前执行，共 ${fake.stats.encodes} 次编码）`);
  }

  // captureScreenshot：无 page → error；debugger 不可用回退 capturePage；返回结构完整
  {
    const none = await captureScreenshot(null, { nativeImage: makeFakeNativeImage().nativeImage });
    assert.deepStrictEqual(none, { error: 'screenshot-capture-failed' });

    let capturePageCalls = 0;
    const page = {
      capturePage: async () => {
        capturePageCalls += 1;
        return { toPNG: () => Buffer.alloc(2048, 5) };
      },
    };
    const fake = makeFakeNativeImage({ size: { width: 800, height: 600 }, format: () => 40000 });
    const shot = await captureScreenshot(page, { fullPage: true, nativeImage: fake.nativeImage });
    assert.strictEqual(capturePageCalls, 1, '无 debugger 时回退到 capturePage');
    assert.strictEqual(shot.fullPage, true);
    assert.strictEqual(shot.width, 800);
    assert.strictEqual(shot.bytes, 40000);
    assert.ok(typeof shot.base64 === 'string' && shot.base64.length > 0);
    assert.strictEqual(shot.mimeType, 'image/jpeg');
    ok('captureScreenshot：整页无 debugger 时回退视口截图，返回 { base64, mimeType, width, height, bytes, fullPage }');
  }

  // 纯 JS 压缩逻辑耗时（1MB 伪 PNG，假 nativeImage 编码；仅测量逻辑/分片开销，真实 Electron 编码耗时另计）
  {
    let best = Infinity;
    for (let round = 0; round < 5; round++) {
      const fake = makeFakeNativeImage({ size: { width: 1920, height: 1080 } });
      const started = process.hrtime.bigint();
      const result = await compressImage(Buffer.alloc(1024 * 1024, 1), { nativeImage: fake.nativeImage });
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(!result.error);
      if (ms < best) best = ms;
    }
    assert.ok(best < 300, `纯 JS 压缩逻辑耗时 ${best.toFixed(2)}ms 应 < 300ms`);
    console.log(`  [perf] 1MB 伪 PNG 压缩逻辑（假 nativeImage，5 轮取最小）: ${best.toFixed(2)}ms`);
    ok('压缩逻辑耗时 < 300ms（宽松断言）');
  }
}

// ---------------------------------------------------------------------------
// 3. Agent 主链路（mock browser / mock service）
// ---------------------------------------------------------------------------

let callSeq = 0;
function toolCall(name, args, id) {
  callSeq += 1;
  return { id: id || 'call-' + name + '-' + callSeq, name, arguments: args == null ? {} : args };
}

function createFakeBrowser(options = {}) {
  const state = { captures: [], captureResult: options.captureResult };
  const page = { id: 101, isDestroyed: () => false, executeJavaScript: async () => ({ ok: true }) };
  const browser = {
    page: () => page,
    pageInfo: () => ({ url: PAGE_URL, title: 'Dashboard', loading: false, incognito: state.incognito === true }),
    snapshot: () => ({ ok: true }),
    control: async () => ({ ok: true }),
    savedLogins: () => ({ candidates: [] }),
    savedLoginCredential: () => null,
  };
  if (options.noCapture !== true) {
    browser.captureScreenshot = async input => {
      state.captures.push(input);
      if (typeof state.captureResult === 'function') return state.captureResult(input);
      return state.captureResult || {
        base64: PNG_BASE64, mimeType: 'image/png', width: 800, height: 600, bytes: Math.ceil(PNG_BASE64.length * 3 / 4),
      };
    };
  }
  return { browser, state };
}

function createFakeService(options = {}) {
  let queue = [];
  const requests = [];
  const payloads = [];
  return {
    requests,
    payloads,
    script(...items) { queue = items.slice(); },
    read: () => ({
      providers: [{ id: 'p1', name: 'Fake', enabled: true, protocol: options.protocol !== undefined ? options.protocol : 'openai', models: [options.model || 'm1'] }],
    }),
    async chat(_model, request) {
      const plainRequest = JSON.parse(JSON.stringify({
        system: request.system,
        messages: request.messages,
        tools: request.tools,
      }));
      requests.push(plainRequest);
      let view = { system: request.system, messages: request.messages, tools: request.tools };
      if (typeof request.beforeSend === 'function') {
        const outcome = await request.beforeSend(view);
        if (outcome && outcome.error) return { error: outcome.error };
        if (outcome && outcome.payload) view = outcome.payload;
      }
      payloads.push(view);
      const next = queue.shift();
      if (!next) throw new Error('unexpected model call');
      return next;
    },
  };
}

function createHarness(options = {}) {
  const dir = tempDir();
  const policyFile = path.join(dir, 'agent-policy.json');
  if (options.policy) fs.writeFileSync(policyFile, JSON.stringify(options.policy), 'utf8');
  const auditFile = path.join(dir, 'agent-audit.json');
  const fake = createFakeBrowser(options);
  const service = createFakeService(options);
  const agent = createAgent({
    getAI: () => service,
    browser: fake.browser,
    policyFile,
    runtimeMode: options.runtimeMode,
    auditFile,
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    onChange: () => {},
    onDelta: () => {},
  });
  return { agent, service, browser: fake.browser, browserState: fake.state, dir, auditFile };
}

async function finish(agent, decide) {
  const confirms = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const state = agent.snapshot();
    if (state.confirm) {
      confirms.push(state.confirm);
      let decision = typeof decide === 'function' ? decide(state.confirm) : decide;
      if (decision === undefined || decision === null) decision = 'allow';
      const result = agent.confirmTool({ id: state.confirm.id, decision });
      assert.ok(!result.error, 'confirmTool 失败：' + result.error);
      await sleep(2);
      continue;
    }
    if (!state.running) return { state, confirms };
    await sleep(5);
  }
  throw new Error('等待 Agent 运行结束超时');
}

function hasImageBlock(messages) {
  return (messages || []).some(message => Array.isArray(message?.content)
    && message.content.some(block => block && (block.type === 'image' || block.type === 'image_url')));
}

function imageBlocks(messages) {
  const blocks = [];
  for (const message of messages || []) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) if (block && block.type === 'image') blocks.push(block);
  }
  return blocks;
}

function toolMessages(request, name) {
  return (request.messages || []).filter(message => message.role === 'tool' && message.name === name);
}

function noBase64(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.ok(!text.includes(PNG_BASE64), label + ' 不应包含截图 base64 原文');
  assert.ok(!text.includes('data:image'), label + ' 不应包含图像 data URL');
  assert.ok(!text.includes(PNG_BASE64.slice(0, 24)), label + ' 不应包含截图 base64 片段');
}

async function testPromptDefaults() {
  section('默认不自动附图');
  const h = createHarness({ policy: { mode: 'standard' } });
  h.service.script({ content: '普通回答', toolCalls: [] });
  assert.deepStrictEqual(h.agent.send('你好'), {});
  const { state } = await finish(h.agent);
  assert.strictEqual(state.error, '');
  assert.strictEqual(h.browserState.captures.length, 0, '未调用工具时不得截图');
  assert.strictEqual(h.service.payloads.length, 1);
  assert.ok(!hasImageBlock(h.service.payloads[0].messages));
  noBase64(h.service.payloads[0], '普通请求');
  ok('模型未调用 capture_screenshot 时不截图、请求中无图像块');
}

async function testStrictFlow() {
  section('strict：截图 → 动作确认 → 外发确认 → 仅脱敏（无图像）');
  const dataDir = tempDir();
  const h = createHarness({ policy: { mode: 'strict' }, dataDir });
  await h.agent.whenReady();
  h.service.script(
    { content: '', toolCalls: [toolCall('capture_screenshot', { fullPage: false, label: '确认布局' })] },
    { content: '已根据文字元信息回答', toolCalls: [] },
  );
  assert.deepStrictEqual(h.agent.send('帮我看看页面布局'), {});
  const { state, confirms } = await finish(h.agent, confirm => {
    if (confirm.kind === 'egress') return 'allow-redacted';
    return 'allow';
  });
  assert.strictEqual(state.error, '');
  assert.strictEqual(h.browserState.captures.length, 1, '应截取一次');
  assert.deepStrictEqual(h.browserState.captures[0], { fullPage: false });

  // 确认序列：先动作确认（strict 下 R1 收紧），再外发确认。
  const actionConfirms = confirms.filter(item => item.kind === 'action');
  const egressConfirms = confirms.filter(item => item.kind === 'egress');
  assert.strictEqual(actionConfirms.length, 1, 'strict 下 capture_screenshot（R1）应有 1 次动作确认');
  assert.strictEqual(actionConfirms[0].name, 'capture_screenshot');
  assert.strictEqual(actionConfirms[0].risk, 'R1');
  assert.strictEqual(actionConfirms[0].egressLevel, 'L2');
  assert.strictEqual(actionConfirms[0].message, t('agent.confirm.actionMessage', { tool: t('agent.tool.capture_screenshot'), origin: 'https://example.com' }));
  assert.strictEqual(egressConfirms.length, 1, '截图外发应触发 1 次外发确认');
  const egress = egressConfirms[0];
  assert.strictEqual(egress.egressLevel, 'L2');
  assert.strictEqual(egress.allowRaw, false, 'strict 模式外发确认不允许原样发送');
  assert.deepStrictEqual(egress.categories.map(item => item.id), ['screenshot']);
  assert.strictEqual(egress.categories[0].labelKey, 'agent.confirm.category.screenshot');
  assert.deepStrictEqual(egress.scopes, ['once']);

  // 发往模型的最终 payload：含工具元信息，但没有任何图像块 / base64；占位文字说明已省略。
  const second = h.service.payloads[1];
  assert.ok(second, '第二步请求应已发送');
  assert.ok(!hasImageBlock(second.messages), '仅允许脱敏时请求中不得出现图像块');
  noBase64(second.messages, '脱敏后的请求消息');
  const placeholder = second.messages.some(message => Array.isArray(message.content)
    && message.content.some(block => block && block.type === 'text' && block.text === EGRESS_IMAGE_OMITTED_TEXT));
  assert.ok(placeholder, '脱敏版本应以文字占位替代图像');
  // 第二步请求里还有紧随工具结果的图像说明文本（已被占位替换）与工具元信息。
  const toolMeta = toolMessages(second, 'capture_screenshot');
  assert.strictEqual(toolMeta.length, 1);
  assert.ok(!('data:image' in toolMeta[0]));
  assert.ok(toolMeta[0].content.includes('"screenshot":true'));
  assert.ok(JSON.parse(toolMeta[0].content).artifactId, '工具结果应带 artifactId');

  // 原始请求（闸门之前）里图像块位于紧随工具结果的 user 消息中，且工具消息文本内容不含 base64。
  const rawSecond = h.service.requests[1];
  assert.strictEqual(imageBlocks(rawSecond.messages).length, 1);
  const rawTool = toolMessages(rawSecond, 'capture_screenshot')[0];
  noBase64(rawTool.content, '工具消息文本');

  // 第二步执行完之后本地历史里的截图图像已被移除：再发一轮不应再出现图像块，也不应再弹外发确认。
  h.service.script({ content: '继续回答', toolCalls: [] });
  assert.deepStrictEqual(h.agent.send('继续看截图内容'), {});
  const secondRun = await finish(h.agent);
  assert.strictEqual(secondRun.confirms.length, 0, '图像已降级移除，后续请求不应重复外发确认');
  const lastPayload = h.service.payloads[h.service.payloads.length - 1];
  assert.ok(!hasImageBlock(lastPayload.messages));
  noBase64(lastPayload.messages, '后续请求');

  // 审计：不含 base64 / 图像原文；egress 记录带 screenshot 类别。
  const auditJson = h.agent.auditExport('json').data;
  noBase64(auditJson, '审计导出');
  const audited = h.agent.auditQuery({ kind: 'egress' }).items;
  assert.ok(audited.some(item => Array.isArray(item.categories) && item.categories.includes('screenshot')), '审计应有 screenshot 类别的 egress 记录');
  const action = h.agent.auditQuery({ kind: 'action', tool: 'capture_screenshot' }).items;
  assert.strictEqual(action.length, 1);
  assert.strictEqual(action[0].decision, 'confirm');
  assert.strictEqual(action[0].outcome, 'executed');

  // 落盘：会话持久化剥离图像；数据目录内任何文件都不含 base64。
  h.agent.flush();
  await sleep(20);
  const persisted = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else persisted.push(full);
    }
  };
  walk(dataDir);
  for (const file of persisted) {
    const text = fs.readFileSync(file).toString('utf8');
    assert.ok(!text.includes(PNG_BASE64) && !text.includes(PNG_BASE64.slice(0, 24)), path.basename(file) + ' 不应落盘截图 base64');
  }
  ok('strict：动作+外发确认；仅脱敏时请求无图像（文字占位）；审计/落盘无 base64；后续不重复确认');
}

async function testStandardAllowRaw() {
  section('standard：allow-raw 才发送图像；不选则降级');
  const h = createHarness({ policy: { mode: 'standard' } });
  h.service.script(
    { content: '', toolCalls: [toolCall('capture_screenshot', { fullPage: true })] },
    { content: '我看到了截图', toolCalls: [] },
  );
  assert.deepStrictEqual(h.agent.send('截个整页截图看看'), {});
  const first = await finish(h.agent, confirm => (confirm.kind === 'egress' ? 'allow-raw' : 'allow'));
  assert.strictEqual(first.state.error, '');
  const confirms = first.confirms;
  assert.strictEqual(confirms.filter(item => item.kind === 'action').length, 0, 'standard 下 R1 自动放行，无动作确认');
  const egress = confirms.filter(item => item.kind === 'egress');
  assert.strictEqual(egress.length, 1);
  assert.strictEqual(egress[0].allowRaw, true, 'standard 模式外发确认允许原样发送');
  assert.deepStrictEqual(egress[0].categories.map(item => item.id), ['screenshot']);
  assert.strictEqual(h.browserState.captures[0].fullPage, true);

  // 原样发送：最终 payload 中图像块位于工具结果之后的 user 消息，data/mimeType 完整。
  const sent = h.service.payloads[1];
  const blocks = imageBlocks(sent.messages);
  assert.strictEqual(blocks.length, 1, 'allow-raw 时图像应随请求发送');
  assert.strictEqual(blocks[0].mimeType, 'image/png');
  assert.strictEqual(blocks[0].data, PNG_BASE64);
  const carrier = sent.messages.find(message => Array.isArray(message.content) && message.content.some(block => block && block.type === 'image'));
  assert.strictEqual(carrier.role, 'user');
  assert.strictEqual(carrier.content[0].type, 'text');
  assert.ok(carrier.content[0].text.includes('capture_screenshot'));
  // 工具消息仍为纯文本元信息
  const tool = toolMessages(sent, 'capture_screenshot')[0];
  assert.strictEqual(typeof tool.content, 'string');
  noBase64(tool.content, '工具消息');

  // 下一轮：图像仍在历史里，标准模式需再次确认；这次仅允许脱敏 → 图像被丢弃并同步从本地历史移除。
  h.service.script({ content: '好的', toolCalls: [] });
  assert.deepStrictEqual(h.agent.send('继续看截图内容'), {});
  const second = await finish(h.agent, confirm => (confirm.kind === 'egress' ? 'allow-redacted' : 'allow'));
  assert.strictEqual(second.confirms.filter(item => item.kind === 'egress').length, 1, 'L2 历史每轮需重新确认');
  const afterRedact = h.service.payloads[h.service.payloads.length - 1];
  assert.ok(!hasImageBlock(afterRedact.messages), '选择仅脱敏后请求中不应有图像');
  const auditJson = h.agent.auditExport('json').data;
  noBase64(auditJson, '审计导出');
  assert.ok(auditJson.includes('"screenshot"'), '审计应记录 screenshot 类别（仅类别名，不含图像数据）');
  ok('standard：allow-raw 保留图像（user 内容块）；下一轮仅脱敏后无图像且本地移除');
}

async function testEgressDeny() {
  section('拒绝外发');
  const h = createHarness({ policy: { mode: 'standard' } });
  h.service.script(
    { content: '', toolCalls: [toolCall('capture_screenshot', {})] },
    { content: '不应到达', toolCalls: [] },
  );
  assert.deepStrictEqual(h.agent.send('截图'), {});
  const { state, confirms } = await finish(h.agent, confirm => (confirm.kind === 'egress' ? 'deny' : 'allow'));
  assert.strictEqual(state.error, EGRESS_CONFIRM_DENIED_MESSAGE, '拒绝外发应返回明确错误');
  assert.strictEqual(confirms.filter(item => item.kind === 'egress').length, 1);
  assert.strictEqual(h.service.payloads.length, 1, '被拒绝的第二次请求不得发送');
  for (const payload of h.service.payloads) assert.ok(!hasImageBlock(payload.messages));
  const rawSecond = h.service.requests[1];
  assert.strictEqual(imageBlocks(rawSecond.messages).length, 1, '闸门之前图像块存在（用于确认预览）');
  noBase64(h.agent.auditExport('json').data, '被拒绝后的审计');
  ok('拒绝外发：明确错误、请求未发出、审计无 base64');
}

async function testVisionDegrade() {
  section('模型不支持视觉时自动降级');
  for (const variant of [
    { protocol: 'ollama', model: 'llama3', label: 'ollama 非视觉模型' },
    { protocol: '', model: 'm1', label: '协议缺失' },
  ]) {
    const h = createHarness({ policy: { mode: 'standard' }, protocol: variant.protocol, model: variant.model });
    h.service.script(
      { content: '', toolCalls: [toolCall('capture_screenshot', { fullPage: false })] },
      { content: '已根据文字描述回答', toolCalls: [] },
    );
    assert.deepStrictEqual(h.agent.send('看看页面截图'), {});
    const { state, confirms } = await finish(h.agent);
    assert.strictEqual(state.error, '', variant.label + ' 不应报错');
    assert.strictEqual(confirms.length, 0, variant.label + ' 降级路径不应触发任何确认');
    assert.strictEqual(h.browserState.captures.length, 0, variant.label + ' 不应捕获截图');
    const second = h.service.payloads[1];
    assert.ok(!hasImageBlock(second.messages));
    const tool = toolMessages(second, 'capture_screenshot')[0];
    const parsed = JSON.parse(tool.content);
    assert.strictEqual(parsed.screenshot, false);
    assert.strictEqual(parsed.degraded, true);
    assert.strictEqual(parsed.reason, 'vision-unsupported');
    assert.strictEqual(parsed.message, t('agent.screenshot.degraded'));
    assert.strictEqual(parsed.page.url, PAGE_URL);
    assert.strictEqual(parsed.page.title, 'Dashboard');
    noBase64(tool.content, '降级结果');
    ok(variant.label + '：降级为文字元信息，不截图、不报错、不触发确认');
  }
  // ollama 视觉模型（llava）走正常截图路径
  const vision = createHarness({ policy: { mode: 'standard' }, protocol: 'ollama', model: 'llava:13b' });
  vision.service.script(
    { content: '', toolCalls: [toolCall('capture_screenshot', {})] },
    { content: 'done', toolCalls: [] },
  );
  assert.deepStrictEqual(vision.agent.send('看看截图'), {});
  await finish(vision.agent, confirm => (confirm.kind === 'egress' ? 'allow-raw' : 'allow'));
  assert.strictEqual(vision.browserState.captures.length, 1, 'ollama llava 应视为支持视觉');
  assert.strictEqual(imageBlocks(vision.service.payloads[1].messages).length, 1);
  ok('ollama llava 模型正常截图并（allow-raw 时）发送图像');
}

async function testToolErrorsAndArtifact() {
  section('工具错误 / artifact / 浏览器能力缺失');
  // 1) 截图结果未超预算：工具结果仍在模型侧可见（未外置），artifact 只存元信息，不含 base64。
  const h = createHarness({ policy: { mode: 'standard' } });
  h.service.script(
    { content: '', toolCalls: [toolCall('capture_screenshot', { label: '图表' })] },
    { content: 'done', toolCalls: [] },
    { content: 'second', toolCalls: [] },
    { content: 'third', toolCalls: [] },
  );
  assert.deepStrictEqual(h.agent.send('看看截图内容'), {});
  await finish(h.agent, confirm => (confirm.kind === 'egress' ? 'allow-redacted' : 'allow'));
  const second = h.service.requests[1];
  const tool = toolMessages(second, 'capture_screenshot')[0];
  const parsed = JSON.parse(tool.content);
  assert.strictEqual(parsed.screenshot, true);
  assert.strictEqual(parsed.mimeType, 'image/png');
  assert.strictEqual(parsed.width, 800);
  assert.strictEqual(parsed.height, 600);
  assert.strictEqual(parsed.fullPage, false);
  assert.strictEqual(parsed.label, '图表');
  assert.strictEqual(parsed.withinBudget, true);
  assert.ok(/^a\d+$/.test(parsed.artifactId), 'artifactId 应为 artifact store id');
  assert.strictEqual(parsed.vision.protocol, 'openai');
  assert.ok(!('base64' in parsed) && !('data' in parsed), '工具结果不得包含图像数据');
  assert.ok(parsed.note && parsed.note.length > 0);
  // 通过 get_tool_output 读取 artifact：只有元信息，无 base64。
  h.service.script({ content: '', toolCalls: [toolCall('get_tool_output', { id: parsed.artifactId })] }, { content: 'done', toolCalls: [] });
  assert.deepStrictEqual(h.agent.send('读取 artifact'), {});
  await finish(h.agent, confirm => (confirm.kind === 'egress' ? 'allow-redacted' : 'allow'));
  const latest = h.service.payloads[h.service.payloads.length - 1];
  const artifactTool = toolMessages(latest, 'get_tool_output')[0];
  const artifactPayload = JSON.parse(artifactTool.content);
  assert.strictEqual(artifactPayload.tool, 'capture_screenshot');
  const artifactMeta = JSON.parse(artifactPayload.content);
  assert.strictEqual(artifactMeta.kind, 'image');
  assert.strictEqual(artifactMeta.width, 800);
  assert.strictEqual(artifactMeta.mimeType, 'image/png');
  assert.ok(!('base64' in artifactMeta) && !('data' in artifactMeta), 'artifact 内容不得包含图像数据');
  noBase64(artifactTool.content, 'get_tool_output 读取截图 artifact');
  ok('工具结果仅元信息 + artifactId；artifact 只存元信息（kind:image），不含 base64');

  // 2) 浏览器未提供截图能力 → 明确错误，不抛异常
  {
    const h2 = createHarness({ policy: { mode: 'standard' }, noCapture: true });
    h2.service.script(
      { content: '', toolCalls: [toolCall('capture_screenshot', {})] },
      { content: 'done', toolCalls: [] },
    );
    assert.deepStrictEqual(h2.agent.send('截图'), {});
    const { state } = await finish(h2.agent);
    assert.strictEqual(state.error, '');
    const toolMsg = toolMessages(h2.service.payloads[1], 'capture_screenshot')[0];
    assert.ok(JSON.parse(toolMsg.content).error.includes(t('agent.error.screenshotUnavailable')));
    assert.ok(!hasImageBlock(h2.service.payloads[1].messages));
    ok('浏览器无截图能力：返回明确错误，不抛异常');
  }

  // 3) 浏览器返回异常大的图像（超过硬上限）→ 拒绝，不附着、不外发
  {
    const big = { base64: Buffer.alloc(MAX_SCREENSHOT_BYTES * 4 + 1000, 0x41).toString('base64'), mimeType: 'image/jpeg', width: 4000, height: 6000, bytes: MAX_SCREENSHOT_BYTES * 4 + 1000 };
    const h3 = createHarness({ policy: { mode: 'standard' }, captureResult: big });
    h3.service.script(
      { content: '', toolCalls: [toolCall('capture_screenshot', {})] },
      { content: 'done', toolCalls: [] },
    );
    assert.deepStrictEqual(h3.agent.send('截图'), {});
    const { state, confirms } = await finish(h3.agent);
    assert.strictEqual(state.error, '');
    assert.strictEqual(confirms.length, 0, '超限图像不进入会话，无外发确认');
    const toolMsg = toolMessages(h3.service.payloads[1], 'capture_screenshot')[0];
    assert.ok(JSON.parse(toolMsg.content).error.includes(t('agent.error.screenshotTooLarge')));
    assert.ok(!hasImageBlock(h3.service.payloads[1].messages));
    ok('超限图像（>4×预算）被拒绝，不进入会话与外发');
  }

  // 4) 浏览器返回错误对象 / 非法 base64 → 工具错误
  {
    const h4 = createHarness({ policy: { mode: 'standard' }, captureResult: { error: 'boostrap-failed' } });
    h4.service.script({ content: '', toolCalls: [toolCall('capture_screenshot', {})] }, { content: 'done', toolCalls: [] });
    assert.deepStrictEqual(h4.agent.send('截图'), {});
    await finish(h4.agent);
    const toolMsg = toolMessages(h4.service.payloads[1], 'capture_screenshot')[0];
    assert.ok(JSON.parse(toolMsg.content).error.includes(t('agent.error.screenshotFailed')));
    ok('浏览器返回 error 时映射为工具错误');
  }
}

// ---------------------------------------------------------------------------
// 4. ai.js 多模态映射
// ---------------------------------------------------------------------------

function jsonResponse(data) {
  return {
    ok: true,
    status: 200,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    async json() { return data; },
  };
}

function installFetchMock(responder) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: init?.body ? JSON.parse(init.body) : null });
    return responder ? responder(url, init, calls.length) : jsonResponse({ choices: [{ message: { content: 'ok' } }] });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const SETTINGS = {
  openai: { protocol: 'openai', endpoint: 'https://api.example.com/v1/chat/completions', key: 'sk-test', model: 'gpt-4o' },
  anthropic: { protocol: 'anthropic', endpoint: 'https://api.anthropic.com/v1/messages', key: 'k-test', model: 'claude-3-5-sonnet' },
  gemini: { protocol: 'gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta', key: 'k-test', model: 'gemini-2.0-flash' },
  ollama: { protocol: 'ollama', endpoint: 'http://localhost:11434/api/chat', key: '', model: 'llava' },
};

function multimodalRequest() {
  return {
    system: '你是助手',
    messages: [
      { role: 'user', content: '看看这个' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'capture_screenshot', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', name: 'capture_screenshot', content: '{"screenshot":true}' },
      { role: 'user', content: [{ type: 'text', text: '页面截图如下' }, { type: 'image', mimeType: 'image/png', data: PNG_BASE64 }] },
    ],
    tools: [],
  };
}

async function testAiMapping() {
  section('ai.js 四协议图像块映射');
  // OpenAI 兼容
  {
    const mock = installFetchMock(async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    try {
      const result = await chatAI(SETTINGS.openai, multimodalRequest());
      assert.strictEqual(result.error, undefined);
      const body = mock.calls[0].body;
      assert.strictEqual(body.model, 'gpt-4o');
      assert.deepStrictEqual(body.messages[0], { role: 'system', content: '你是助手' });
      assert.deepStrictEqual(body.messages[1], { role: 'user', content: '看看这个' });
      assert.strictEqual(body.messages[2].tool_calls[0].id, 'c1');
      assert.deepStrictEqual(body.messages[3], { role: 'tool', tool_call_id: 'c1', content: '{"screenshot":true}' });
      assert.deepStrictEqual(body.messages[4], {
        role: 'user',
        content: [
          { type: 'text', text: '页面截图如下' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + PNG_BASE64 } },
        ],
      });
      ok('OpenAI 兼容：user.content 数组 → text + image_url(data URL)');
    } finally { mock.restore(); }
  }
  // Anthropic
  {
    const mock = installFetchMock(async () => jsonResponse({ content: [{ type: 'text', text: 'ok' }] }));
    try {
      const result = await chatAI(SETTINGS.anthropic, multimodalRequest());
      assert.strictEqual(result.error, undefined);
      const body = mock.calls[0].body;
      const toolResult = body.messages[2];
      assert.strictEqual(toolResult.role, 'user');
      assert.deepStrictEqual(toolResult.content, [{ type: 'tool_result', tool_use_id: 'c1', content: '{"screenshot":true}' }]);
      assert.deepStrictEqual(body.messages[3], {
        role: 'user',
        content: [
          { type: 'text', text: '页面截图如下' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 } },
        ],
      });
      ok('Anthropic：user.content 数组 → text + image(base64 source)');
    } finally { mock.restore(); }
  }
  // Gemini
  {
    const mock = installFetchMock(async () => jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }));
    try {
      const result = await chatAI(SETTINGS.gemini, multimodalRequest());
      assert.strictEqual(result.error, undefined);
      const body = mock.calls[0].body;
      const userImage = body.contents[3];
      assert.strictEqual(userImage.role, 'user');
      assert.deepStrictEqual(userImage.parts, [
        { text: '页面截图如下' },
        { inlineData: { mimeType: 'image/png', data: PNG_BASE64 } },
      ]);
      ok('Gemini：parts → text + inlineData{mimeType,data}');
    } finally { mock.restore(); }
  }
  // Ollama
  {
    const mock = installFetchMock(async () => jsonResponse({ message: { content: 'ok' } }));
    try {
      const result = await chatAI(SETTINGS.ollama, multimodalRequest());
      assert.strictEqual(result.error, undefined);
      const body = mock.calls[0].body;
      // system → user → assistant(tool_calls) → tool → user(图像内容块)
      assert.deepStrictEqual(body.messages[4], { role: 'user', content: '页面截图如下', images: [PNG_BASE64] });
      assert.deepStrictEqual(body.messages[3], { role: 'tool', content: '{"screenshot":true}', tool_name: 'capture_screenshot' });
      ok('Ollama：user 消息 images:[base64]，文本仍在 content');
    } finally { mock.restore(); }
  }
  // 流式路径：body 构建相同，图像块仍被映射（mock 返回 JSON 走同一组装路径）
  {
    const mock = installFetchMock(async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    try {
      const result = await chatAI(SETTINGS.openai, multimodalRequest(), undefined, () => {});
      assert.strictEqual(result.error, undefined);
      const body = mock.calls[0].body;
      assert.strictEqual(body.stream, true);
      assert.deepStrictEqual(body.messages[4].content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,' + PNG_BASE64 } });
      ok('流式路径：stream=true 时图像块映射一致');
    } finally { mock.restore(); }
  }
  // 纯文本请求体形状严格不变
  {
    const plain = {
      system: '你是助手',
      messages: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '在的' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'wait', arguments: { ms: 10 } }] },
        { role: 'tool', toolCallId: 'c1', name: 'wait', content: '{"ok":true}' },
      ],
      tools: [],
    };
    const expectBodies = {
      openai: { role: 'assistant', content: '在的' },
      anthropic: { type: 'text' },
      gemini: { text: '你好' },
      ollama: { role: 'user', content: '你好' },
    };
    for (const protocol of ['openai', 'anthropic', 'gemini', 'ollama']) {
      const mock = installFetchMock(async () => {
        if (protocol === 'anthropic') return jsonResponse({ content: [{ type: 'text', text: 'ok' }] });
        if (protocol === 'gemini') return jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
        if (protocol === 'ollama') return jsonResponse({ message: { content: 'ok' } });
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
      });
      try {
        const result = await chatAI(SETTINGS[protocol], plain);
        assert.strictEqual(result.error, undefined);
        const body = mock.calls[0].body;
        const serialized = JSON.stringify(body);
        assert.ok(!serialized.includes('image_url') && !serialized.includes('inlineData') && !serialized.includes('"images"'), protocol + ' 纯文本请求不应出现任何图像字段');
        // 纯文本 user 消息保持原有字符串/单文本块形状
        if (protocol === 'openai') assert.deepStrictEqual(body.messages[1], { role: 'user', content: '你好' });
        if (protocol === 'ollama') assert.deepStrictEqual(body.messages[1], { role: 'user', content: '你好' });
        if (protocol === 'anthropic') assert.deepStrictEqual(body.messages[0], { role: 'user', content: [{ type: 'text', text: '你好' }] });
        if (protocol === 'gemini') assert.deepStrictEqual(body.contents[0], { role: 'user', parts: [{ text: '你好' }] });
        assert.ok(expectBodies[protocol]);
      } finally { mock.restore(); }
    }
    ok('纯文本请求体四协议形状与改造前完全一致（无图像字段）');
  }
  // 兼容 { type:'image_url', url } 输入
  {
    const mock = installFetchMock(async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    try {
      const request = {
        system: '',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', url: 'data:image/jpeg;base64,' + PNG_BASE64 }] }],
        tools: [],
      };
      await chatAI(SETTINGS.openai, request);
      assert.strictEqual(mock.calls[0].body.messages[0].content[1].image_url.url, 'data:image/jpeg;base64,' + PNG_BASE64);
      ok('image_url 块输入也能归一化为图像内容块');
    } finally { mock.restore(); }
  }
}

function testSupportsVision() {
  section('supportsVision 表驱动');
  const cases = [
    ['openai', 'gpt-4o', undefined, true],
    ['openai', 'deepseek-chat', undefined, true],
    ['anthropic', 'claude-3-5-sonnet', undefined, true],
    ['gemini', 'gemini-2.0-flash', undefined, true],
    ['ollama', 'llava', undefined, true],
    ['ollama', 'llava:13b', undefined, true],
    ['ollama', 'bakllava', undefined, true],
    ['ollama', 'minicpm-v', undefined, true],
    ['ollama', 'qwen2.5-vl:7b', undefined, true],
    ['ollama', 'qwen3.5:9b', undefined, true],
    ['ollama', 'llama3.2-vision', undefined, true],
    ['ollama', 'llama3', undefined, false],
    ['ollama', 'qwen2.5', undefined, false],
    ['ollama', '', undefined, false],
    ['gemini', 'gemini-2.0-flash', false, false],
    ['ollama', 'llama3', true, true],
    ['openai', 'gpt-4o', false, false],
    ['unknown', 'x', undefined, false],
    ['', 'x', undefined, false],
    [undefined, undefined, undefined, false],
  ];
  for (const [protocol, model, override, expected] of cases) {
    assert.strictEqual(supportsVision(protocol, model, override), expected, `${protocol}/${model}/${override} 应返回 ${expected}`);
  }
  ok(`${cases.length} 组表驱动断言通过`);
}

// ---------------------------------------------------------------------------
// 5. 外发闸门：图像块扫描 / 分类 / 方案
// ---------------------------------------------------------------------------

function testEgressImageBlocks() {
  section('agent-egress 图像块处理');
  // 用形似“口令/令牌赋值”的 base64 文本，验证不会因为 base64 里的可打印字符被误脱敏。
  const tricky = Buffer.from('token=abc123 password=hunter2').toString('base64');
  const payload = {
    system: '你是助手',
    messages: [
      { role: 'user', content: '看看这个' },
      { role: 'tool', toolCallId: 'c1', name: 'capture_screenshot', content: '{"screenshot":true,"width":800,"height":600}' },
      { role: 'user', content: [{ type: 'text', text: '页面截图如下' }, { type: 'image', mimeType: 'image/png', data: tricky }] },
    ],
    tools: [],
  };
  const snapshot = JSON.stringify(payload);
  const scan = scanPayload(payload);
  assert.strictEqual(JSON.stringify(payload), snapshot, 'scanPayload 不得修改入参');
  assert.deepStrictEqual(scan.secrets, [], 'base64 图像数据不应被误判为机密');
  assert.strictEqual(scan.changed, false);
  // 安全版本：无图像块、无 base64，替换为文字占位
  const safeBlocks = scan.redactedPayload.messages[2].content;
  assert.strictEqual(safeBlocks.length, 2);
  assert.strictEqual(safeBlocks[1].type, 'text');
  assert.strictEqual(safeBlocks[1].text, EGRESS_IMAGE_OMITTED_TEXT);
  assert.ok(!JSON.stringify(scan.redactedPayload).includes(tricky), 'redactedPayload 不得包含图像 base64');
  assert.strictEqual(scan.redactedPayload.messages[2].content[0].text, '页面截图如下', '文本块保留');
  // 原样版本：图像块原样保留（仅 L3 脱敏）
  assert.deepStrictEqual(scan.rawWithSecretsRedacted.messages[2].content[1], { type: 'image', mimeType: 'image/png', data: tricky });
  ok('scanPayload：不崩溃、不修改入参、不误脱敏；redacted 无图像，raw 保留图像');

  // classifyL2：图像块 → screenshot；工具消息本身不重复计 L2
  const classified = classifyL2(payload);
  assert.deepStrictEqual(classified.categories, ['screenshot']);
  assert.strictEqual(classified.details.screenshot, 1, '同一张截图只由图像内容块计 1 项');
  // 仅有工具元信息（无图像块）时不计 L2
  const metaOnly = classifyL2({
    system: '',
    messages: [{ role: 'tool', toolCallId: 'c1', name: 'capture_screenshot', content: '{"screenshot":true,"width":800}' }],
    tools: [],
  });
  assert.deepStrictEqual(metaOnly.categories, [], '截图的文字元信息不单独计 L2（避免每轮重复确认）');
  ok('classifyL2：图像块 → screenshot 1 项；工具元信息不重复计 L2');

  // planEgress：strict 只能脱敏；standard 允许原样发送
  const strictPlan = planEgress(payload, { mode: 'strict', origin: 'https://example.com' });
  assert.strictEqual(strictPlan.level, 'L2');
  assert.strictEqual(strictPlan.action, 'confirm');
  assert.deepStrictEqual(strictPlan.categories, ['screenshot']);
  assert.strictEqual(strictPlan.requires.confirm.allowRaw, false);
  assert.ok(!JSON.stringify(strictPlan.redactedPayload).includes(tricky));
  const standardPlan = planEgress(payload, { mode: 'standard', origin: 'https://example.com' });
  assert.strictEqual(standardPlan.action, 'confirm');
  assert.strictEqual(standardPlan.requires.confirm.allowRaw, true);
  assert.ok(JSON.stringify(standardPlan.rawPayload).includes(tricky), '原样版本保留图像');
  assert.ok(!JSON.stringify(standardPlan.redactedPayload).includes(tricky), '脱敏版本恒不含图像');
  // 无痕：恒逐次确认且不可原样发送
  const incognitoPlan = planEgress(payload, { mode: 'standard', incognito: true, origin: 'https://example.com' });
  assert.strictEqual(incognitoPlan.action, 'confirm');
  assert.strictEqual(incognitoPlan.requires.confirm.allowRaw, false);
  ok('planEgress：strict/无痕 allowRaw=false；standard allowRaw=true；redacted 恒无图像');
}

// ---------------------------------------------------------------------------
// 6. 预算估算：图像块固定估值
// ---------------------------------------------------------------------------

function testBudgetEstimate() {
  section('预算估算：图像块按固定估值计');
  const bigData = 'A'.repeat(300000);
  const withImage = estimateRequestTokens({
    system: '',
    messages: [{ role: 'user', content: [{ type: 'text', text: '截图' }, { type: 'image', mimeType: 'image/jpeg', data: bigData }] }],
    tools: [],
  });
  assert.ok(withImage.total < 3000, `带 300KB 图像块的请求估算 ${withImage.total} tokens 应远小于 base64 长度（按图像固定估值计）`);
  assert.ok(withImage.total > 1000, '图像块应计入固定估值（≥1024）');
  const withoutImage = estimateRequestTokens({
    system: '',
    messages: [{ role: 'user', content: [{ type: 'text', text: '截图' }] }],
    tools: [],
  });
  assert.ok(withImage.total - withoutImage.total >= 1024, '图像块相对纯文本应增加约 1024 tokens');
  ok(`图像块估值固定：300KB base64 请求估算 ${withImage.total} tokens（纯文本 ${withoutImage.total}）`);
}

// ---------------------------------------------------------------------------

async function main() {
  try {
    testMetadata();
    await testCompressLogic();
    await testPromptDefaults();
    await testStrictFlow();
    await testStandardAllowRaw();
    await testEgressDeny();
    await testVisionDegrade();
    await testToolErrorsAndArtifact();
    await testAiMapping();
    testSupportsVision();
    testEgressImageBlocks();
    testBudgetEstimate();
    console.log('\nscreenshot tests passed');
  } finally {
    cleanup();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
