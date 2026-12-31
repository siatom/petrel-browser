// 通过 CDP Network 域监听当前标签页的网络请求，供海燕 Agent 读取接口请求与响应。
// 仅在 Agent 运行期间按需附加到当前页面，运行结束后分离，避免常驻开销。

const MAX_RECORDS = 100;
const MAX_POST_DATA = 4000;
const MAX_PARSE_LENGTH = 1024 * 1024;
const REDACTED = '[已脱敏]';
const SENSITIVE_HEADER = /auth|cookie|token|secret|password|passwd|pwd|session|csrf|xsrf|api[-_]?key|credential|signature/i;
const SENSITIVE_KEY = /password|passwd|passcode|^pwd$|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature|^sign$|^sig$/i;
const SENSITIVE_PARAM = /password|passwd|passcode|^pwd$|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature|^sign$|^sig$|^code$|^key$|^ticket$|^st$/i;
// JSON 中这些字段名虽然命中关键词但只是元信息，保留原值方便模型理解结构。
const SAFE_KEY = /^(?:token_?type|token_?count|token_?limit|has_?password|password_?strength|session_?count|secret_?count|authorized)$/i;
// OAuth/PKCE 查询参数中的公开字段，不属于敏感信息。
const SAFE_PARAM = /^(?:code_challenge|code_challenge_method|code_verifier|response_type|grant_type|scope|client_id|redirect_uri|state)$/i;
const SENSITIVE_TEXT = /("?[A-Za-z0-9_.-]*(?:password|passwd|pwd|passcode|secret|token|authorization|cookie|session|csrf|xsrf|api[-_]?key|apikey|credential|private[-_]?key|signature)[A-Za-z0-9_.-]*"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^,;&}\]\s]+)/gi;
const BINARY_MIME = /^(image|audio|video|font)\/|^(application\/(pdf|zip|octet-stream|wasm|x-protobuf|grpc))/i;

function isSensitiveKey(key) {
  const name = String(key ?? '').trim();
  if (!name || SAFE_KEY.test(name)) return false;
  return SENSITIVE_KEY.test(name);
}

function redactValue(value, depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1);
  }
  return out;
}

// 对 key=value&... 形式的查询串或表单体按键脱敏。
function redactParamString(text) {
  const input = String(text ?? '');
  if (!input) return input;
  let changed = false;
  const output = input.split('&').map(pair => {
    const index = pair.indexOf('=');
    if (index <= 0) return pair;
    const key = pair.slice(0, index);
    let decoded = key;
    try {
      decoded = decodeURIComponent(key.replace(/\+/g, ' '));
    } catch {
      // 保留原始键名判断。
    }
    if (SAFE_PARAM.test(decoded) || !SENSITIVE_PARAM.test(decoded)) return pair;
    changed = true;
    return key + '=' + encodeURIComponent(REDACTED);
  });
  return changed ? output.join('&') : input;
}

function redactText(text) {
  return String(text ?? '').replace(SENSITIVE_TEXT, (_match, prefix) => prefix + '"' + REDACTED + '"');
}

function redactBody(raw, mimeType) {
  if (typeof raw !== 'string' || !raw) return raw;
  const type = String(mimeType || '').toLowerCase();
  const trimmed = raw.trimStart();
  const looksJson = type.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[');
  if (looksJson && raw.length <= MAX_PARSE_LENGTH) {
    try {
      return JSON.stringify(redactValue(JSON.parse(raw)));
    } catch {
      // 非法 JSON 时退回文本脱敏。
    }
  }
  if (type.includes('x-www-form-urlencoded') || /^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)+$/.test(trimmed.slice(0, 512))) {
    return redactParamString(raw);
  }
  return redactText(raw);
}

function redactUrl(raw) {
  const value = String(raw ?? '');
  if (!value) return value;
  try {
    const url = new URL(value);
    let changed = false;
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
      changed = true;
    }
    if (url.search) {
      const query = url.search.slice(1);
      const next = redactParamString(query);
      if (next !== query) {
        url.search = '?' + next;
        changed = true;
      }
    }
    return changed ? url.href : value;
  } catch {
    return redactText(value);
  }
}

function redactHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADER.test(key) ? REDACTED : String(value).slice(0, 400);
  }
  return out;
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return String(value ?? '');
  }
  return '';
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
      return;
    }
    if (method === 'Network.loadingFailed') {
      const record = latest.get(params.requestId);
      if (!record) return;
      record.failed = true;
      record.errorText = params.errorText || '';
      if (params.canceled) record.errorText = record.errorText || '已取消';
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
