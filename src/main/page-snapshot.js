'use strict';

// A2 页面快照与增量 diff（纯函数 + 页面注入脚本）。
//
// 设计约束（见 docs/agent-adr.md D7、agent-todo.md §2.6 PF2、§4 A2）：
// - 注入脚本完全自包含（经 fn.toString() 后由 executeJavaScript 执行），只调用一次
//   document.querySelectorAll(INTERACTIVE_SELECTOR)，元素数硬上限 80；
// - 在空闲帧执行（requestIdleCallback + timeout，不支持时 setTimeout(0)），返回 Promise；
// - 不写入 window 全局、不保留观察器/定时器；重复注入不泄漏；
// - 稳定 ref 记录在元素属性 data-petrel-snap-ref 上（与 read_page 的 data-petrel-agent-ref 互不影响），
//   单调序号记录在 <html data-petrel-snap-seq>，重复注入复用既有 ref，新元素分配新编号；
// - 摘要/全量两种尺寸上限；摘要文本格式化为纯字符串拼接；diff 加权 drift 超阈值时提示全量刷新；
// - 完整快照仅按最近使用缓存 2 个标签（LRU，上限来自 PERF_BUDGET.memory.snapshotLruTabs）。

const { PERF_BUDGET } = require('../shared/agent-perf-budget');

const SNAPSHOT_VERSION = 1;
const REF_ATTR = 'data-petrel-snap-ref';
const REF_SEQ_ATTR = 'data-petrel-snap-seq';
const REF_PATTERN = /^[A-Za-z0-9_-]{1,24}$/;
const MAX_ELEMENTS_HARD_LIMIT = PERF_BUDGET.pageScript.maxElements; // 80
const MAX_TEXT_HARD_LIMIT = 20000;
const MAX_ELEMENT_LABEL = 80;
const MAX_HREF = 200;
const MAX_VALUE = 80;
const MAX_FORMS = 20;
const MAX_FORM_FIELDS = MAX_ELEMENTS_HARD_LIMIT;
const IDLE_TIMEOUT_MS = 120;

const SNAPSHOT_LIMITS = Object.freeze({
  summary: Object.freeze({ maxElements: 40, maxTextChars: 1200 }),
  full: Object.freeze({ maxElements: MAX_ELEMENTS_HARD_LIMIT, maxTextChars: 4000 }),
});

const SUMMARY_MAX_CHARS = 2400; // ≈1k tokens 的字符近似（CJK≈1 token/字、拉丁≈4 字符/token）
const DIFF_MAX_CHARS = 600;
const DRIFT_THRESHOLD = 0.5;

// ---------------------------------------------------------------------------
// 注入脚本（页面内执行，必须完全自包含）
// ---------------------------------------------------------------------------

function snapshotScript(args) {
  args = args || {};
  var win = window;
  var doc = document;
  var REF_ATTR = 'data-petrel-snap-ref';
  var SEQ_ATTR = 'data-petrel-snap-seq';
  var SELECTOR = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="searchbox"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"],[role="combobox"],[tabindex]:not([tabindex="-1"]),[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],[onclick]';
  var now = function () {
    return win.performance && typeof win.performance.now === 'function' ? win.performance.now() : Date.now();
  };
  var toInt = function (value, fallback, min, max) {
    var n = Number(value);
    if (!isFinite(n)) n = fallback;
    n = Math.floor(n);
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  };
  var maxElements = toInt(args.maxElements, 80, 1, 80);
  var maxTextChars = toInt(args.maxTextChars, 4000, 0, 20000);
  var idleTimeout = toInt(args.idleTimeout, 120, 0, 2000);
  var startedAt = now();

  var clean = function (value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\s+/g, ' ').trim();
  };
  var clip = function (value, limit) {
    var text = clean(value);
    return text.length > limit ? text.slice(0, limit) : text;
  };

  var collect = function () {
    var rootEl = doc.documentElement;
    // 稳定 ref 序号：沿用页面上的既有计数，保证多次快照之间单调递增、不复用已移除元素的编号。
    var seq = 0;
    if (rootEl) {
      var stored = parseInt(rootEl.getAttribute(SEQ_ATTR) || '', 10);
      if (isFinite(stored) && stored > 0) seq = stored;
    }

    var root = doc.body || rootEl;
    var title = doc.title || '';
    var url = '';
    try { url = win.location ? win.location.href : ''; } catch (error) { url = ''; }
    var lang = '';
    if (rootEl) lang = rootEl.getAttribute('lang') || '';
    var description = '';
    try {
      var metas = doc.getElementsByTagName('meta');
      for (var m = 0; m < metas.length; m++) {
        var metaKey = (metas[m].getAttribute('name') || metas[m].getAttribute('property') || '').toLowerCase();
        if (metaKey === 'description' || metaKey === 'og:description') {
          var content = metas[m].getAttribute('content') || '';
          if (!description || metaKey === 'description') description = content;
          if (metaKey === 'description') break;
        }
      }
    } catch (error) {}

    var bodyText = '';
    try { bodyText = root ? (root.innerText || root.textContent || '') : ''; } catch (error) { bodyText = ''; }
    var cleanedText = clean(bodyText);
    var textLength = cleanedText.length;
    var text = cleanedText;
    var textClipped = false;
    if (text.length > maxTextChars) {
      text = text.slice(0, maxTextChars);
      textClipped = true;
    }

    // 单次遍历：只做一次元素查询（SELECTOR 见上），先收集可见元素，名额有剩余再补隐藏元素。
    var nodes = doc.querySelectorAll(SELECTOR);
    var candidates = [];
    var seenNodes = new Set();
    for (i = 0; i < nodes.length; i++) {
      if (nodes[i] && !seenNodes.has(nodes[i])) {
        seenNodes.add(nodes[i]);
        candidates.push(nodes[i]);
      }
    }
    // 补充 cursor:pointer 的可见元素（如 li/div/span 绑定点击事件的菜单、选项卡），不额外调用元素查询。
    var skipTags = { html: 1, head: 1, meta: 1, link: 1, title: 1, script: 1, style: 1, option: 1, optgroup: 1, br: 1, hr: 1 };
    var allNodes = typeof doc.getElementsByTagName === 'function' ? doc.getElementsByTagName('*') : [];
    var visitedNodes = new Set(seenNodes);
    var scannedNodes = 0;
    for (i = 0; i < allNodes.length && candidates.length < 160; i++) {
      if (scannedNodes >= 5000) break;
      var extra = allNodes[i];
      if (!extra || extra.nodeType !== 1 || visitedNodes.has(extra)) continue;
      visitedNodes.add(extra);
      scannedNodes += 1;
      var extraTag = String(extra.tagName || '').toLowerCase();
      if (skipTags[extraTag]) continue;
      var extraAncestor = extra.parentElement;
      var nested = false;
      while (extraAncestor && extraAncestor !== root && extraAncestor !== doc.body) {
        if (seenNodes.has(extraAncestor)) { nested = true; break; }
        extraAncestor = extraAncestor.parentElement;
      }
      if (nested) continue;
      if (typeof extra.querySelector === 'function') {
        try { if (extra.querySelector(SELECTOR)) continue; } catch (error) {}
      }
      var extraVisible = true;
      try {
        var extraRect = extra.getBoundingClientRect();
        if (!extraRect || extraRect.width <= 0 || extraRect.height <= 0) extraVisible = false;
      } catch (error) { extraVisible = false; }
      if (extraVisible) {
        try {
          var extraStyle = win.getComputedStyle(extra);
          if (!extraStyle || extraStyle.cursor !== 'pointer' || extraStyle.visibility === 'hidden' || extraStyle.visibility === 'collapse' || extraStyle.display === 'none' || extraStyle.opacity === '0') extraVisible = false;
        } catch (error) { extraVisible = false; }
      }
      if (!extraVisible || extra.getAttribute('aria-hidden') === 'true') continue;
      seenNodes.add(extra);
      candidates.push(extra);
    }
    if (candidates.length > 1 && typeof candidates[0].compareDocumentPosition === 'function') {
      candidates.sort(function (a, b) {
        if (a === b) return 0;
        var pos = a.compareDocumentPosition(b);
        if (pos & 4) return -1;
        if (pos & 2) return 1;
        return 0;
      });
    }
    var totalInteractive = Math.max(nodes.length, candidates.length);
    var skippedInputs = 0;
    var visibleEls = [];
    var hiddenEls = [];
    var i;
    for (i = 0; i < candidates.length; i++) {
      if (visibleEls.length >= maxElements) break;
      var el = candidates[i];
      if (!el || el.nodeType !== 1) continue;
      var tagName = (el.tagName || '').toUpperCase();
      if (tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') {
        skippedInputs += 1;
        continue;
      }
      var visible = true;
      try {
        var rect = el.getBoundingClientRect();
        if (!rect || rect.width <= 0 || rect.height <= 0) visible = false;
      } catch (error) { visible = false; }
      if (visible) {
        try {
          var style = win.getComputedStyle(el);
          if (style && (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' || style.opacity === '0')) visible = false;
        } catch (error) {}
      }
      if (visible && el.getAttribute('aria-hidden') === 'true') visible = false;
      if (visible) visibleEls.push(el);
      else if (hiddenEls.length < maxElements) hiddenEls.push(el);
    }

    var describe = function (element, isVisible) {
      var tag = (element.tagName || '').toLowerCase();
      var ref = element.getAttribute(REF_ATTR);
      if (ref && /^s\d+$/.test(ref)) {
        var existing = parseInt(ref.slice(1), 10);
        if (isFinite(existing) && existing > seq) seq = existing;
      } else {
        seq += 1;
        ref = 's' + seq;
        try { element.setAttribute(REF_ATTR, ref); } catch (error) {}
      }
      var type = '';
      if (tag === 'input') type = (element.getAttribute('type') || 'text').toLowerCase();
      else if (tag === 'button') type = (element.getAttribute('type') || 'submit').toLowerCase();
      var isPassword = tag === 'input' && (type === 'password' || element.type === 'password');
      var role = element.getAttribute('role') || '';
      if (!role) {
        if (tag === 'a') role = 'link';
        else if (tag === 'button') role = 'button';
        else if (tag === 'textarea') role = 'textbox';
        else if (tag === 'select') role = 'combobox';
        else if (tag === 'input') {
          if (type === 'checkbox') role = 'checkbox';
          else if (type === 'radio') role = 'radio';
          else if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') role = 'button';
          else if (type === 'search') role = 'searchbox';
          else role = 'textbox';
        } else if (element.isContentEditable) role = 'textbox';
        else if (element.getAttribute('onclick') !== null) role = 'button';
      }
      var item = { ref: ref, tag: tag };
      if (role) item.role = clip(role, 24);
      var textContent = '';
      if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
        var inner = '';
        try { inner = element.innerText || element.textContent || ''; } catch (error) { inner = ''; }
        textContent = clip(inner, 80);
      } else if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) {
        textContent = clip(element.value, 80);
      }
      if (textContent) item.text = textContent;
      var ariaLabel = clip(element.getAttribute('aria-label'), 80);
      if (ariaLabel) item.ariaLabel = ariaLabel;
      var titleAttr = clip(element.getAttribute('title'), 80);
      if (titleAttr) item.title = titleAttr;
      if (tag === 'a') {
        var hrefAttr = element.getAttribute('href');
        if (hrefAttr) {
          var hrefValue = hrefAttr;
          try { hrefValue = element.href || hrefAttr; } catch (error) { hrefValue = hrefAttr; }
          var clippedHref = clip(hrefValue, 200);
          if (clippedHref) item.href = clippedHref;
        }
      }
      if (type) item.type = type.slice(0, 24);
      var nameAttr = clip(element.getAttribute('name'), 80);
      if (nameAttr) item.name = nameAttr;
      var placeholder = clip(element.getAttribute('placeholder'), 80);
      if (placeholder) item.placeholder = placeholder;
      // 密码框永不含 value（即使为空也不写入该字段）。
      if (!isPassword) {
        if (tag === 'input' && type !== 'checkbox' && type !== 'radio') {
          item.value = clip(element.value, 80);
        } else if (tag === 'textarea' || tag === 'select') {
          item.value = clip(element.value, 80);
        }
      }
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) item.checked = Boolean(element.checked);
      item.disabled = Boolean(element.disabled);
      item.visible = isVisible;
      return item;
    };

    // 排除被跳过的 hidden 输入：totalInteractive 表示真正参与筛选的可交互元素数。
    totalInteractive = Math.max(0, totalInteractive - skippedInputs);
    var elements = [];
    var outEls = [];
    var seen = Object.create(null);
    for (i = 0; i < visibleEls.length && elements.length < maxElements; i++) {
      var visibleItem = describe(visibleEls[i], true);
      elements.push(visibleItem);
      outEls.push(visibleEls[i]);
      seen[visibleItem.ref] = true;
    }
    for (i = 0; i < hiddenEls.length && elements.length < maxElements; i++) {
      var hiddenItem = describe(hiddenEls[i], false);
      elements.push(hiddenItem);
      outEls.push(hiddenEls[i]);
      seen[hiddenItem.ref] = true;
    }

    var focusedRef = null;
    var active = doc.activeElement;
    if (active && typeof active.getAttribute === 'function') {
      var activeRef = active.getAttribute(REF_ATTR);
      if (activeRef && seen[activeRef]) focusedRef = activeRef;
    }

    // 表单状态由已采集元素聚合（不再做第二次 DOM 遍历）。
    var forms = [];
    var formMap = new Map();
    for (i = 0; i < elements.length; i++) {
      var elx = outEls[i];
      var formEl = elx.form || (typeof elx.closest === 'function' ? elx.closest('form') : null);
      if (!formEl) continue;
      var entry = formMap.get(formEl);
      if (!entry) {
        var action = '';
        var method = 'get';
        try {
          var actionAttr = formEl.getAttribute('action');
          action = actionAttr ? String(formEl.action || actionAttr) : '';
        } catch (error) { action = ''; }
        try {
          method = String(formEl.getAttribute('method') || formEl.method || 'get').toLowerCase();
        } catch (error) { method = 'get'; }
        entry = { action: String(action).slice(0, 300), method: method.slice(0, 10), fields: [] };
        formMap.set(formEl, entry);
        forms.push(entry);
      }
      if (entry.fields.length >= 80) continue;
      var fieldInfo = elements[i];
      var fieldType = fieldInfo.type || fieldInfo.tag;
      var isPasswordField = fieldInfo.tag === 'input' && fieldType === 'password';
      var filled = false;
      if (isPasswordField) {
        // 只判断是否已填写，密码明文不进入任何返回字段。
        var secret = elx.value;
        filled = typeof secret === 'string' ? clean(secret).length > 0 : Boolean(secret);
      } else if (typeof fieldInfo.value === 'string') {
        filled = fieldInfo.value.length > 0;
      } else if (typeof fieldInfo.checked === 'boolean') {
        filled = fieldInfo.checked;
      }
      var field = { ref: fieldInfo.ref, name: fieldInfo.name || '', type: fieldType };
      if (!isPasswordField && typeof fieldInfo.value === 'string') field.value = fieldInfo.value;
      if (typeof fieldInfo.checked === 'boolean') field.checked = fieldInfo.checked;
      field.filled = filled;
      entry.fields.push(field);
    }

    var scroll = { x: 0, y: 0, height: 0, viewportHeight: 0 };
    try {
      scroll.x = Math.max(0, Math.round(win.scrollX || win.pageXOffset || 0));
      scroll.y = Math.max(0, Math.round(win.scrollY || win.pageYOffset || 0));
      var scrolling = doc.scrollingElement || rootEl;
      scroll.height = scrolling ? Math.max(0, Math.round(scrolling.scrollHeight)) : 0;
      scroll.viewportHeight = Math.max(0, Math.round(win.innerHeight || (rootEl && rootEl.clientHeight) || 0));
    } catch (error) {}

    var elementCount = 0;
    try { elementCount = doc.getElementsByTagName('*').length; } catch (error) { elementCount = 0; }

    if (rootEl && seq > 0) {
      try { rootEl.setAttribute(SEQ_ATTR, String(seq)); } catch (error) {}
    }

    var elapsedMs = Math.round((now() - startedAt) * 100) / 100;
    return {
      title: String(title || '').slice(0, 300),
      url: String(url || '').slice(0, 2000),
      meta: { description: String(description || '').slice(0, 300), lang: String(lang || '').slice(0, 20) },
      text: text,
      textLength: textLength,
      textClipped: textClipped,
      elements: elements,
      focusedRef: focusedRef,
      scroll: scroll,
      forms: forms,
      readyState: doc.readyState || 'unknown',
      elementCount: elementCount,
      totalInteractive: totalInteractive,
      elapsedMs: elapsedMs,
    };
  };

  // 空闲帧执行：优先 requestIdleCallback（带 timeout 兜底），不支持时退到 setTimeout(0)。
  // 只调度一次，回调执行后无残留句柄/观察器。
  return new Promise(function (resolve) {
    var finished = false;
    var finish = function () {
      if (finished) return;
      finished = true;
      var result;
      try {
        result = collect();
      } catch (error) {
        result = { error: String((error && error.message) || error || 'snapshot failed') };
      }
      resolve(result);
    };
    if (typeof win.requestIdleCallback === 'function') {
      try {
        win.requestIdleCallback(function () { finish(); }, { timeout: idleTimeout });
        return;
      } catch (error) {}
    }
    win.setTimeout(finish, 0);
  });
}

// 释放页面上由快照脚本写入的 ref 属性与序号（由调用方按需注入，快照流程不会自动清除以保持 ref 稳定）。
function clearSnapshotRefsScript() {
  var attr = 'data-petrel-snap-ref';
  var seqAttr = 'data-petrel-snap-seq';
  var cleared = 0;
  var nodes = document.querySelectorAll('[' + attr + ']');
  for (var i = 0; i < nodes.length; i++) {
    try { nodes[i].removeAttribute(attr); } catch (error) {}
    cleared += 1;
  }
  try {
    if (document.documentElement) document.documentElement.removeAttribute(seqAttr);
  } catch (error) {}
  return { cleared: cleared };
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  const base = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.min(Math.max(base, min), max);
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  const base = Number.isFinite(n) ? n : fallback;
  return Math.min(Math.max(base, min), max);
}

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function clipText(value, limit) {
  const text = cleanText(value);
  return text.length > limit ? text.slice(0, limit) : text;
}

function truncateWithMarker(text, limit, marker) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.length <= limit) return value;
  const suffix = marker || '…(已截断)';
  if (limit <= suffix.length) return value.slice(0, Math.max(0, limit));
  return value.slice(0, limit - suffix.length) + suffix;
}

function finiteInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(Math.floor(n), 1e9));
}

function roundMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// 规范化：buildSnapshot
// ---------------------------------------------------------------------------

function normalizeElement(input, index, usedRefs, reservedRefs) {
  if (!input || typeof input !== 'object') return null;
  const tag = clipText(input.tag, 24).toLowerCase() || 'unknown';
  let ref = String(input.ref ?? '').trim();
  if (!REF_PATTERN.test(ref) || usedRefs.has(ref)) {
    let n = index + 1;
    while (usedRefs.has('s' + n) || (reservedRefs && reservedRefs.has('s' + n))) n += 1;
    ref = 's' + n;
  }
  usedRefs.add(ref);

  const type = clipText(input.type, 24).toLowerCase();
  const isPassword = type === 'password' || input.password === true;
  const role = clipText(input.role, 24);
  const text = clipText(input.text, MAX_ELEMENT_LABEL);
  const ariaLabel = clipText(input.ariaLabel, MAX_ELEMENT_LABEL);
  const title = clipText(input.title, MAX_ELEMENT_LABEL);
  const href = clipText(input.href, MAX_HREF);
  const name = clipText(input.name, MAX_ELEMENT_LABEL);
  const placeholder = clipText(input.placeholder, MAX_ELEMENT_LABEL);
  const isFormField = tag === 'input' || tag === 'textarea' || tag === 'select';

  const item = { ref, tag };
  if (role) item.role = role;
  if (text) item.text = text;
  if (ariaLabel) item.ariaLabel = ariaLabel;
  if (title) item.title = title;
  if (href) item.href = href;
  if (type) item.type = type;
  if (name) item.name = name;
  if (placeholder) item.placeholder = placeholder;
  // 密码框永不含 value（纵深防御：即使上游 raw 带了 value 也在此剥离）。
  if (!isPassword && isFormField && input.value !== undefined && input.value !== null) {
    item.value = clipText(input.value, MAX_VALUE);
  }
  if (!isPassword && typeof input.checked === 'boolean') item.checked = input.checked;
  item.disabled = Boolean(input.disabled);
  item.visible = input.visible !== false;
  return item;
}

function normalizeForms(input) {
  if (!Array.isArray(input)) return [];
  const forms = [];
  for (const form of input.slice(0, MAX_FORMS)) {
    if (!form || typeof form !== 'object') continue;
    const action = clipText(form.action, 500);
    const method = clipText(form.method, 10).toLowerCase() || 'get';
    const fields = [];
    const rawFields = Array.isArray(form.fields) ? form.fields : [];
    for (const rawField of rawFields.slice(0, MAX_FORM_FIELDS)) {
      if (!rawField || typeof rawField !== 'object') continue;
      const ref = String(rawField.ref ?? '').trim();
      if (!REF_PATTERN.test(ref)) continue;
      const type = clipText(rawField.type, 24).toLowerCase();
      const isPassword = type === 'password' || rawField.password === true;
      const hasValue = !isPassword && rawField.value !== undefined && rawField.value !== null;
      const value = hasValue ? clipText(rawField.value, MAX_VALUE) : undefined;
      const field = { ref, name: clipText(rawField.name, MAX_ELEMENT_LABEL), type };
      if (value !== undefined) field.value = value;
      if (!isPassword && typeof rawField.checked === 'boolean') field.checked = rawField.checked;
      field.filled = rawField.filled !== undefined ? Boolean(rawField.filled) : Boolean(value);
      fields.push(field);
    }
    if (!fields.length) continue;
    forms.push({ action, method, fields });
  }
  return forms;
}

function buildSnapshot(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const opts = options && typeof options === 'object' ? options : {};
  const mode = opts.mode === 'summary' ? 'summary' : 'full';
  const limits = SNAPSHOT_LIMITS[mode];
  const maxElements = clampInt(opts.maxElements, limits.maxElements, 1, MAX_ELEMENTS_HARD_LIMIT);
  const maxTextChars = clampInt(opts.maxTextChars, limits.maxTextChars, 0, MAX_TEXT_HARD_LIMIT);

  const rawElements = Array.isArray(raw.elements) ? raw.elements : [];
  const reservedRefs = new Set();
  for (const rawEl of rawElements) {
    const ref = rawEl && typeof rawEl === 'object' ? String(rawEl.ref ?? '').trim() : '';
    if (REF_PATTERN.test(ref)) reservedRefs.add(ref);
  }
  const usedRefs = new Set();
  const elements = [];
  for (let i = 0; i < rawElements.length && elements.length < maxElements; i += 1) {
    const item = normalizeElement(rawElements[i], i, usedRefs, reservedRefs);
    if (item) elements.push(item);
  }

  const cleanedRawText = cleanText(raw.text);
  const declaredTextLength = Number.isFinite(Number(raw.textLength)) && Number(raw.textLength) >= 0
    ? Math.floor(Number(raw.textLength))
    : 0;
  const textLength = Math.max(cleanedRawText.length, declaredTextLength);
  const text = cleanedRawText.slice(0, maxTextChars);
  const textTruncated = Boolean(raw.textClipped) || textLength > text.length;

  const totalInteractiveRaw = Number(raw.totalInteractive);
  const totalInteractive = Number.isFinite(totalInteractiveRaw) && totalInteractiveRaw >= 0
    ? Math.floor(totalInteractiveRaw)
    : rawElements.length;
  const elementsTruncated = rawElements.length > elements.length || totalInteractive > elements.length;

  const focusedRaw = String(raw.focusedRef ?? '').trim();
  const focusedRef = REF_PATTERN.test(focusedRaw) && usedRefs.has(focusedRaw) ? focusedRaw : null;

  const metaRaw = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  const meta = {
    description: clipText(metaRaw.description, 300),
    lang: clipText(metaRaw.lang, 20),
  };

  const scrollRaw = raw.scroll && typeof raw.scroll === 'object' ? raw.scroll : {};
  const scroll = {
    x: finiteInt(scrollRaw.x),
    y: finiteInt(scrollRaw.y),
    height: finiteInt(scrollRaw.height),
    viewportHeight: finiteInt(scrollRaw.viewportHeight),
  };

  const forms = normalizeForms(raw.forms);
  const fieldsCount = forms.reduce((sum, form) => sum + form.fields.length, 0);

  const readyStateRaw = clipText(raw.readyState, 16).toLowerCase();
  const readyState = readyStateRaw === 'loading' || readyStateRaw === 'interactive' || readyStateRaw === 'complete'
    ? readyStateRaw
    : 'unknown';
  const elementCount = finiteInt(raw.elementCount, 0);
  const elapsedMs = roundMs(raw.elapsedMs);
  const truncated = { text: textTruncated, elements: elementsTruncated };

  const capturedRaw = opts.capturedAt !== undefined ? opts.capturedAt : raw.capturedAt;
  const capturedAtNumber = Number(capturedRaw);

  return {
    version: SNAPSHOT_VERSION,
    mode,
    capturedAt: Number.isFinite(capturedAtNumber) && capturedAtNumber > 0 ? Math.floor(capturedAtNumber) : 0,
    title: clipText(raw.title, 300),
    url: clipText(raw.url, 2000),
    meta,
    text,
    elements,
    focusedRef,
    scroll,
    forms,
    state: { readyState, elementCount, textLength, truncated, elapsedMs },
    stats: {
      elements: elements.length,
      textChars: text.length,
      forms: forms.length,
      fields: fieldsCount,
      totalElements: elementCount,
      totalInteractive,
      textLength,
    },
    truncated,
    elapsedMs,
  };
}

// ---------------------------------------------------------------------------
// 摘要与紧凑 diff 文本
// ---------------------------------------------------------------------------

function elementLabel(el) {
  if (!el || typeof el !== 'object') return '';
  for (const key of ['text', 'ariaLabel', 'title', 'placeholder', 'name']) {
    if (typeof el[key] === 'string' && el[key]) return el[key].slice(0, MAX_ELEMENT_LABEL);
  }
  if (typeof el.value === 'string' && el.value) return el.value.slice(0, MAX_ELEMENT_LABEL);
  return '';
}

function clipHref(href) {
  const value = String(href || '');
  if (!value) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'data:' && parsed.protocol !== 'blob:') {
      return clipText(parsed.pathname + (parsed.search ? parsed.search.slice(0, 40) : ''), 60) || '/';
    }
  } catch (error) {}
  return clipText(value, 60);
}

function outlineOf(el) {
  if (!el || typeof el !== 'object') return '';
  const label = elementLabel(el);
  const role = el.role || el.tag || 'el';
  let piece = String(el.ref || '?') + ' ' + role + (label ? ' "' + clipText(label, 40) + '"' : '');
  if (typeof el.href === 'string' && el.href) {
    const target = clipHref(el.href);
    if (target) piece += ' ' + target;
  }
  return piece;
}

function formatOutline(elements, budget) {
  if (!Array.isArray(elements) || !elements.length) return budget >= 6 ? '[元素] 无' : '';
  const head = '[元素] ' + elements.length + '个';
  if (budget <= head.length) return '';
  let line = head + ': ';
  let shown = 0;
  for (const el of elements) {
    const piece = outlineOf(el);
    const sep = shown === 0 ? '' : ' | ';
    const reserve = 12; // 预留 " | …+N" / 截断标记
    if (line.length + sep.length + piece.length + reserve > budget) break;
    line += sep + piece;
    shown += 1;
  }
  if (shown === 0) return truncateWithMarker(head, budget, '…');
  if (shown < elements.length) line += ' | …+' + (elements.length - shown);
  return line.length > budget ? truncateWithMarker(line, budget, '…') : line;
}

function formatSummary(snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const opts = options && typeof options === 'object' ? options : {};
  const maxChars = clampInt(opts.maxChars, SUMMARY_MAX_CHARS, 80, 20000);
  const headerLines = ['[页面] ' + (clipText(snapshot.title, 120) || '(无标题)')];
  if (snapshot.url) headerLines.push('[URL] ' + clipText(snapshot.url, 200));
  const header = headerLines.join('\n');
  if (header.length >= maxChars) return truncateWithMarker(header, maxChars, '…(摘要已截断)');
  const remaining = maxChars - header.length - 1;
  if (remaining <= 0) return header;

  const text = typeof snapshot.text === 'string' ? snapshot.text : '';
  const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  const parts = [header];
  let left = remaining;

  let textLine = '';
  const textBudget = elements.length > 0 ? Math.floor(left * 0.5) : Math.max(0, left - 16);
  if (text) {
    if (textBudget > 16) {
      const excerpt = text.slice(0, Math.max(0, textBudget - 8));
      textLine = '[文本] ' + excerpt + (excerpt.length < text.length ? '…' : '');
      textLine = truncateWithMarker(textLine, textBudget, '…(文本截断)');
    } else {
      textLine = '[文本] (略)';
    }
  } else {
    textLine = '[文本] (空)';
  }
  if (textLine) {
    parts.push(textLine);
    left -= textLine.length + 1;
  }

  const elementsBudget = Math.max(0, left - 1);
  if (elements.length) {
    const outline = formatOutline(elements, elementsBudget);
    if (outline) parts.push(outline);
  } else if (elementsBudget >= 6) {
    parts.push('[元素] 无');
  }

  return truncateWithMarker(parts.join('\n'), maxChars, '…(摘要已截断)');
}

// ---------------------------------------------------------------------------
// 增量 diff
// ---------------------------------------------------------------------------

const ELEMENT_COMPARE_FIELDS = ['role', 'text', 'ariaLabel', 'title', 'href', 'type', 'name', 'placeholder', 'value', 'checked', 'disabled', 'visible'];

function changedFields(prevEl, nextEl) {
  const fields = [];
  if ((prevEl.tag || '') !== (nextEl.tag || '')) fields.push('tag');
  for (const field of ELEMENT_COMPARE_FIELDS) {
    if (field === 'checked' || field === 'disabled' || field === 'visible') {
      const before = field === 'visible' ? prevEl.visible !== false : Boolean(prevEl[field]);
      const after = field === 'visible' ? nextEl.visible !== false : Boolean(nextEl[field]);
      if (before !== after) fields.push(field);
    } else {
      const before = prevEl[field] === undefined || prevEl[field] === null ? '' : String(prevEl[field]);
      const after = nextEl[field] === undefined || nextEl[field] === null ? '' : String(nextEl[field]);
      if (before !== after) fields.push(field);
    }
  }
  return fields;
}

function emptyDiff(overrides = {}) {
  return {
    added: [],
    removed: [],
    changed: [],
    textChanged: false,
    titleChanged: false,
    urlChanged: false,
    drift: 0,
    invalidRefs: [],
    fullRefresh: false,
    ...overrides,
  };
}

// 漂移权重：元素增删改（0.65）> 文本变化（0.2）> 标题变化（0.05）；URL 变化直接触发全量刷新（+0.9）。
// drift 超过阈值（默认 0.5）或 URL 变化时 fullRefresh=true，此时上一份快照的全部 ref 记入 invalidRefs。
function diffSnapshots(prev, next, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const threshold = clampNumber(opts.driftThreshold, DRIFT_THRESHOLD, 0, 1);
  if (!next || typeof next !== 'object') {
    return emptyDiff({ fullRefresh: true, drift: 0 });
  }
  const nextEls = Array.isArray(next.elements) ? next.elements : [];
  if (!prev || typeof prev !== 'object') {
    const added = nextEls
      .filter(el => el && el.ref)
      .map(el => ({ ref: String(el.ref), tag: el.tag || '', text: elementLabel(el) }));
    return emptyDiff({ added, drift: 1, fullRefresh: true });
  }

  const prevEls = Array.isArray(prev.elements) ? prev.elements : [];
  const prevMap = new Map();
  for (const el of prevEls) if (el && el.ref) prevMap.set(String(el.ref), el);
  const nextMap = new Map();
  for (const el of nextEls) if (el && el.ref) nextMap.set(String(el.ref), el);

  const added = [];
  const changed = [];
  for (const [ref, el] of nextMap) {
    if (!prevMap.has(ref)) {
      added.push({ ref, tag: el.tag || '', text: elementLabel(el) });
      continue;
    }
    const fields = changedFields(prevMap.get(ref), el);
    if (fields.length) changed.push({ ref, fields });
  }
  const removed = [];
  for (const ref of prevMap.keys()) {
    if (!nextMap.has(ref)) removed.push(ref);
  }

  const textChanged = cleanText(prev.text) !== cleanText(next.text);
  const titleChanged = cleanText(prev.title) !== cleanText(next.title);
  const urlChanged = String(prev.url || '') !== String(next.url || '');

  const baseline = Math.max(prevMap.size, nextMap.size, 1);
  const elementScore = Math.min(1, (added.length + removed.length + changed.length) / baseline);
  let drift = 0.65 * elementScore;
  if (textChanged) drift += 0.2;
  if (titleChanged) drift += 0.05;
  if (urlChanged) drift += 0.9;
  drift = Math.round(Math.min(1, Math.max(0, drift)) * 1000) / 1000;

  const fullRefresh = urlChanged || drift > threshold;
  const prevRefs = Array.from(prevMap.keys());
  const invalidRefs = fullRefresh ? prevRefs.slice() : removed.slice();

  return {
    added,
    removed,
    changed,
    textChanged,
    titleChanged,
    urlChanged,
    drift,
    invalidRefs,
    fullRefresh,
  };
}

function compactDiff(diff, options = {}) {
  if (!diff || typeof diff !== 'object') return '';
  const opts = options && typeof options === 'object' ? options : {};
  const maxChars = clampInt(opts.maxChars, DIFF_MAX_CHARS, 40, 20000);
  const added = Array.isArray(diff.added) ? diff.added : [];
  const removed = Array.isArray(diff.removed) ? diff.removed : [];
  const changed = Array.isArray(diff.changed) ? diff.changed : [];
  const invalidRefs = Array.isArray(diff.invalidRefs) ? diff.invalidRefs : [];
  const drift = clampNumber(diff.drift, 0, 0, 1);

  const head = diff.fullRefresh
    ? '[全量刷新] drift=' + drift.toFixed(2) + '（变化过大，建议改用全量快照）'
    : '[变化] 增' + added.length + ' 删' + removed.length + ' 改' + changed.length + ' drift=' + drift.toFixed(2);
  const flags = '文本:' + (diff.textChanged ? '变化' : '未变')
    + ' 标题:' + (diff.titleChanged ? '变化' : '未变')
    + ' URL:' + (diff.urlChanged ? '变化' : '未变');
  let out = head + '\n' + flags;
  let remaining = maxChars - out.length - 1;
  if (remaining <= 0) return truncateWithMarker(out, maxChars, '…(diff已截断)');

  const removedSet = new Set(removed.map(ref => String(ref)));
  const extraInvalid = invalidRefs.filter(ref => !removedSet.has(String(ref)));
  const sections = [];
  if (added.length) {
    sections.push('[新增] ' + added.map(el => el.ref + ' ' + (el.tag || '') + (el.text ? ' "' + clipText(el.text, 30) + '"' : '')).join(' | '));
  }
  if (changed.length) {
    sections.push('[变更] ' + changed.map(item => item.ref + '[' + (Array.isArray(item.fields) ? item.fields.join(',') : '') + ']').join(' | '));
  }
  if (removed.length) sections.push('[移除] ' + removed.join(', '));
  if (extraInvalid.length) sections.push('[失效ref] ' + extraInvalid.join(', '));

  for (const section of sections) {
    if (remaining <= 0) break;
    const truncatedSection = section.length > remaining;
    const piece = truncatedSection ? truncateWithMarker(section, remaining, '…') : section;
    out += '\n' + piece;
    remaining -= piece.length + 1;
    if (truncatedSection) break;
  }
  return truncateWithMarker(out, maxChars, '…(diff已截断)');
}

// ---------------------------------------------------------------------------
// 快照缓存（LRU，默认最多 2 个标签）
// ---------------------------------------------------------------------------

function normalizeKey(key) {
  return key === null || key === undefined ? '' : String(key);
}

function createSnapshotCache(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fallbackLimit = PERF_BUDGET.memory.snapshotLruTabs; // 2
  const rawLimit = opts.maxTabs !== undefined ? opts.maxTabs : opts.maxEntries;
  const limit = clampInt(rawLimit, fallbackLimit, 1, 16);
  const store = new Map();
  return {
    maxTabs: limit,
    get(key) {
      const k = normalizeKey(key);
      if (!store.has(k)) return undefined;
      const value = store.get(k);
      store.delete(k);
      store.set(k, value);
      return value;
    },
    set(key, snapshot) {
      const k = normalizeKey(key);
      if (store.has(k)) store.delete(k);
      store.set(k, snapshot);
      while (store.size > limit) {
        const oldest = store.keys().next().value;
        store.delete(oldest);
      }
      return snapshot;
    },
    has(key) {
      return store.has(normalizeKey(key));
    },
    invalidate(key) {
      return store.delete(normalizeKey(key));
    },
    clear() {
      store.clear();
    },
    size() {
      return store.size;
    },
    keys() {
      return Array.from(store.keys());
    },
  };
}

// 进程级默认缓存：仅保留最近活跃标签的完整快照（≤2 个，LRU）。
const snapshotCache = createSnapshotCache({ maxTabs: PERF_BUDGET.memory.snapshotLruTabs });

// ---------------------------------------------------------------------------
// 主进程采集入口
// ---------------------------------------------------------------------------

function buildSnapshotScriptCode(args) {
  const payload = args && typeof args === 'object' ? args : {};
  return '(' + snapshotScript.toString() + ')(' + JSON.stringify(payload) + ')';
}

function snapshotKeyOf(options, webContents) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.key !== undefined && opts.key !== null) return normalizeKey(opts.key);
  if (opts.tabId !== undefined && opts.tabId !== null) return normalizeKey(opts.tabId);
  return normalizeKey(webContents && webContents.id);
}

function resolveCache(options, method) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.cache === false || opts.cache === null) return null;
  if (opts.cache && typeof opts.cache[method] === 'function') return opts.cache;
  return snapshotCache;
}

function isUsableWebContents(webContents) {
  if (!webContents || typeof webContents.executeJavaScript !== 'function') return false;
  if (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed()) return false;
  return true;
}

// 采集页面快照并写入 LRU 缓存（默认以 webContents.id 为 key）。
// 约定：webContents 缺失/已销毁、注入失败或脚本返回错误时统一返回 null（不抛异常）。
async function captureSnapshot(webContents, options = {}) {
  if (!isUsableWebContents(webContents)) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const mode = opts.mode === 'summary' ? 'summary' : 'full';
  const limits = SNAPSHOT_LIMITS[mode];
  const scriptArgs = {
    maxElements: clampInt(opts.maxElements, limits.maxElements, 1, MAX_ELEMENTS_HARD_LIMIT),
    maxTextChars: clampInt(opts.maxTextChars, limits.maxTextChars, 0, MAX_TEXT_HARD_LIMIT),
    idleTimeout: clampInt(opts.idleTimeout, IDLE_TIMEOUT_MS, 0, 2000),
  };
  let raw;
  try {
    raw = await webContents.executeJavaScript(buildSnapshotScriptCode(scriptArgs), true);
  } catch (error) {
    return null;
  }
  if (!raw || typeof raw !== 'object' || raw.error) return null;
  const snapshot = buildSnapshot(raw, {
    mode,
    maxElements: opts.maxElements,
    maxTextChars: opts.maxTextChars,
    capturedAt: Date.now(),
  });
  if (!snapshot) return null;
  const cache = resolveCache(opts, 'set');
  if (cache) cache.set(snapshotKeyOf(opts, webContents), snapshot);
  return snapshot;
}

// 采集当前快照并与缓存中的前一份基线做 diff。
// 无前快照（或基线被淘汰）时返回 fullRefresh 结果：text 为全量快照摘要，baselineMissing=true。
// 返回 null 表示采集失败（webContents 不可用/注入异常）。
async function captureDiff(webContents, options = {}) {
  if (!isUsableWebContents(webContents)) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const cache = resolveCache(opts, 'get');
  const key = snapshotKeyOf(opts, webContents);
  const prev = cache ? cache.get(key) : null;

  const captureOptions = Object.assign({}, opts, { cache: cache || false, key });
  const next = await captureSnapshot(webContents, captureOptions);
  if (!next) return null;

  const diff = diffSnapshots(prev || null, next, { driftThreshold: opts.driftThreshold });
  const summary = formatSummary(next, { maxChars: opts.summaryMaxChars });
  const text = diff.fullRefresh ? summary : compactDiff(diff, { maxChars: opts.diffMaxChars });
  return {
    snapshot: next,
    diff,
    fullRefresh: diff.fullRefresh,
    baselineMissing: !prev,
    text,
    summary,
  };
}

// 释放页面上的快照 ref 属性与序号，并使对应缓存失效（供标签关闭/休眠/降级时调用）。
async function clearSnapshotRefs(webContents, options = {}) {
  if (!isUsableWebContents(webContents)) return null;
  const opts = options && typeof options === 'object' ? options : {};
  let result;
  try {
    result = await webContents.executeJavaScript('(' + clearSnapshotRefsScript.toString() + ')()', true);
  } catch (error) {
    return null;
  }
  const cache = resolveCache(opts, 'invalidate');
  if (cache) cache.invalidate(snapshotKeyOf(opts, webContents));
  return result && typeof result === 'object' ? result : { cleared: 0 };
}

module.exports = {
  SNAPSHOT_VERSION,
  REF_ATTR,
  REF_SEQ_ATTR,
  SNAPSHOT_LIMITS,
  SUMMARY_MAX_CHARS,
  DIFF_MAX_CHARS,
  DRIFT_THRESHOLD,
  IDLE_TIMEOUT_MS,
  snapshotScript,
  clearSnapshotRefsScript,
  buildSnapshotScriptCode,
  buildSnapshot,
  formatSummary,
  diffSnapshots,
  compactDiff,
  createSnapshotCache,
  snapshotCache,
  captureSnapshot,
  captureDiff,
  clearSnapshotRefs,
};
