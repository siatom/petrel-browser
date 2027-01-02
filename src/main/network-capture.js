// 通过 CDP Network 域监听当前标签页的网络请求，供燕灵 Agent 读取接口请求与响应。
// 仅在 Agent 运行期间按需附加到当前页面，运行结束后分离，避免常驻开销。
// 脱敏逻辑统一由 ./redact 提供（S3 抽取），本模块只保留采集与列表/响应体读取。

const { redactBody, redactHeaders, redactUrl } = require('./redact');
const { agentEvents, AGENT_EVENTS } = require('./context/events');
const { networkEventPayload, resolveActiveTabId } = require('./agent-host');

const MAX_RECORDS = 100;
const MAX_POST_DATA = 4000;
const MAX_PARSE_LENGTH = 1024 * 1024;
const BINARY_MIME = /^(image|audio|video|font)\/|^(application\/(pdf|zip|octet-stream|wasm|x-protobuf|grpc))/i;

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return String(value ?? '');
  }
  return '';
}

// A4 事件上游：请求完成（loadingFinished / loadingFailed）时发布轻量摘要事件；无订阅者时
// subscriberCount()===0 直接返回，不分配 payload、不触发事件总线惰性激活。payload 只含
// method/url(已脱敏)/status/type/duration/ts，不含 headers/body。活动标签 id 由 index.js 经
// agent-host.setActiveTabIdResolver 注入（避免本模块依赖标签表；未注入回退 null）。
function publishRequestSummary(record) {
  if (!record) return;
  try {
    if (!agentEvents.subscriberCount()) return;
    const payload = networkEventPayload(record, resolveActiveTabId());
    if (payload) agentEvents.publish(AGENT_EVENTS.NETWORK_REQUEST, payload);
  } catch {
    // 事件发布异常不得影响网络监听主流程。
  }
}

function createNetworkCapture() {
  let target = null;
  let owned = false;
  let records = [];
  let latest = new Map();
  let seq = 0;
  let lastError = '';

  function reset() {
    records = [];
    latest = new Map();
    seq = 0;
  }

  function onMessage(_event, method, params) {
    if (!params) return;
    if (method === 'Network.requestWillBeSent') {
      const request = params.request ?? {};
      // 重定向会复用 requestId：把上一条标记为已重定向并新建记录。
      const previous = latest.get(params.requestId);
      if (previous && params.redirectResponse) {
        previous.status = params.redirectResponse.status ?? previous.status;
        previous.statusText = params.redirectResponse.statusText ?? '';
        previous.mimeType = params.redirectResponse.mimeType ?? previous.mimeType;
        previous.responseHeaders = redactHeaders(params.redirectResponse.headers);
        previous.redirected = true;
      }
      const requestHeaders = redactHeaders(request.headers);
      const postData = typeof request.postData === 'string'
        ? redactBody(request.postData.slice(0, 64000), headerValue(request.headers, 'content-type')).slice(0, MAX_POST_DATA)
        : undefined;
      const record = {
        id: ++seq,
        requestId: params.requestId,
        method: request.method || 'GET',
        url: redactUrl(String(request.url || '')),
        resourceType: params.type || 'Other',
        status: 0,
        statusText: '',
        mimeType: '',
        startedAt: Math.round((params.wallTime || Date.now() / 1000) * 1000),
        startedTs: params.timestamp,
        durationMs: null,
        requestHeaders,
        postData,
        responseHeaders: {},
        failed: false,
        errorText: '',
        redirected: false,
      };
      records.push(record);
      latest.set(params.requestId, record);
      if (records.length > MAX_RECORDS) {
        const removed = records.splice(0, records.length - MAX_RECORDS);
        for (const item of removed) {
          if (latest.get(item.requestId) === item) latest.delete(item.requestId);
        }
      }
      return;
    }
    if (method === 'Network.responseReceived') {
      const record = latest.get(params.requestId);
      const response = params.response ?? {};
      if (!record) return;
      record.status = response.status ?? 0;
      record.statusText = response.statusText || '';
      record.mimeType = response.mimeType || '';
      record.responseHeaders = redactHeaders(response.headers);
      return;
    }
    if (method === 'Network.loadingFinished') {
      const record = latest.get(params.requestId);
      if (!record) return;
      if (typeof params.timestamp === 'number' && typeof record.startedTs === 'number') {
        record.durationMs = Math.max(0, Math.round((params.timestamp - record.startedTs) * 1000));
      }
      publishRequestSummary(record);
      return;
    }
    if (method === 'Network.loadingFailed') {
      const record = latest.get(params.requestId);
      if (!record) return;
      record.failed = true;
      record.errorText = params.errorText || '';
      if (params.canceled) record.errorText = record.errorText || '已取消';
      publishRequestSummary(record);
    }
  }

  function onDetach() {
    // 调试器被外部分离（页面销毁、DevTools 抢占等），清理监听避免重复注册。
    const page = target;
    if (page && page.debugger) {
      page.debugger.removeListener('message', onMessage);
      page.debugger.removeListener('detach', onDetach);
    }
    target = null;
    owned = false;
    reset();
  }

  function isActive() {
    return Boolean(owned && target && !target.isDestroyed() && target.debugger?.isAttached());
  }

  function detach() {
    const page = target;
    const wasOwned = owned;
    target = null;
    owned = false;
    if (page && !page.isDestroyed() && page.debugger) {
      page.debugger.removeListener('message', onMessage);
      page.debugger.removeListener('detach', onDetach);
      if (wasOwned && page.debugger.isAttached()) {
        try {
          page.debugger.detach();
        } catch {
          // 分离失败不影响后续流程。
        }
      }
    }
    reset();
    lastError = '';
  }

  async function attach(page) {
    if (!page.debugger) {
      lastError = '当前页面不支持网络监听';
      return false;
    }
    if (page.debugger.isAttached()) {
      lastError = '调试器正被占用，暂时无法监听网络请求';
      return false;
    }
    try {
      page.debugger.attach('1.3');
    } catch (err) {
      lastError = '无法附加网络监听：' + (err?.message || String(err));
      return false;
    }
    owned = true;
    target = page;
    reset();
    lastError = '';
    page.debugger.on('message', onMessage);
    page.debugger.on('detach', onDetach);
    try {
      await page.debugger.sendCommand('Network.enable', {
        maxTotalBufferSize: 10 * 1024 * 1024,
        maxResourceBufferSize: 2 * 1024 * 1024,
        maxPostDataSize: 65536,
      });
    } catch (err) {
      detach();
      lastError = '启用网络监听失败：' + (err?.message || String(err));
      return false;
    }
    return isActive();
  }

  // 跟随当前页面：页面变化时切换监听目标；page 为空时保留现有监听。
  async function follow(page) {
    if (target && (target.isDestroyed() || !target.debugger?.isAttached())) detach();
    if (!page || page.isDestroyed()) return isActive();
    if (target === page) return isActive();
    detach();
    return attach(page);
  }

  function list(args = {}) {
    const mode = args.type === 'all' ? 'all' : args.type === 'api' ? 'api' : 'api';
    const needle = typeof args.url_contains === 'string' ? args.url_contains.trim().toLowerCase() : '';
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
    const items = records.filter(record => {
      if (mode === 'api' && !['XHR', 'Fetch'].includes(record.resourceType)) return false;
      if (needle && !record.url.toLowerCase().includes(needle)) return false;
      return true;
    });
    const active = isActive();
    return {
      capturing: active,
      note: active
        ? '仅包含 Agent 运行期间、网络监听开启之后的请求；更早的请求无法获取。'
        : lastError || '网络监听未开启，请先执行一次页面操作后再查看。',
      total: items.length,
      requests: items.slice(-limit).map(record => ({
        id: record.id,
        method: record.method,
        url: record.url,
        type: record.resourceType,
        status: record.status || undefined,
        statusText: record.statusText || undefined,
        mimeType: record.mimeType || undefined,
        startedAt: record.startedAt,
        durationMs: record.durationMs ?? undefined,
        failed: record.failed || undefined,
        errorText: record.errorText || undefined,
        redirected: record.redirected || undefined,
        requestBody: record.postData ? record.postData.slice(0, 1000) : undefined,
      })),
    };
  }

  async function body(args = {}) {
    const id = Number(args.id);
    const record = records.find(item => item.id === id);
    if (!record) return { error: '未找到该请求，可能已被清理或页面已切换，请重新调用 get_network_requests' };
    if (!isActive()) return { error: lastError || '网络监听已停止，无法读取响应体' };
    if (record.failed) return { error: '请求失败，没有响应体：' + (record.errorText || '未知错误') };
    if (!record.status) return { error: '请求尚未完成或没有收到响应，响应体暂不可用' };
    const maxLength = Math.min(Math.max(Number(args.max_length) || 8000, 200), 20000);
    let response;
    try {
      response = await target.debugger.sendCommand('Network.getResponseBody', { requestId: record.requestId });
    } catch (err) {
      return { error: '无法读取响应体（可能已被浏览器释放，或该类型请求不支持）：' + (err?.message || String(err)) };
    }
    const base = {
      id: record.id,
      method: record.method,
      url: record.url,
      status: record.status,
      statusText: record.statusText || undefined,
      mimeType: record.mimeType || undefined,
      responseHeaders: record.responseHeaders,
    };
    const raw = typeof response?.body === 'string' ? response.body : '';
    if (response?.base64Encoded || BINARY_MIME.test(record.mimeType || '')) {
      return { ...base, base64Encoded: true, byteLength: raw.length, note: '二进制响应，不返回内容' };
    }
    // 响应体中的密码、令牌等敏感字段先脱敏再返回给模型；超大响应只脱敏返回范围内的片段。
    const source = raw.length > MAX_PARSE_LENGTH ? raw.slice(0, maxLength + 512) : raw;
    const redacted = redactBody(source, record.mimeType);
    const truncated = raw.length > maxLength;
    return { ...base, truncated, totalLength: raw.length, body: truncated ? redacted.slice(0, maxLength) + '\n…(已截断)' : redacted };
  }

  return { follow, list, body, stop: detach, isActive };
}

module.exports = { createNetworkCapture, redactBody, redactHeaders, redactUrl };
