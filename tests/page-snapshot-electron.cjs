'use strict';

// A2 页面快照真实 DOM 校验脚本（Electron 运行时，非 pnpm test 自动执行）。
// 运行：node_modules/.bin/electron tests/page-snapshot-electron.cjs
//       （或 npx electron tests/page-snapshot-electron.cjs）
// 覆盖：真实页面元素采集与稳定 ref、密码框无 value、单次遍历耗时 p95 ≤50ms、
// DOM 变更后的 added/changed/removed diff、空闲帧 Promise 执行、
// 注入前后 window 全局与 DOM 属性无残留、重复注入 20 次无泄漏、元素/文本上限、ref 清理。

const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const ps = require(path.join(ROOT, 'src/main/page-snapshot.js'));

const PASSWORD = 'SuperSecret123';
const HARD_TIMEOUT_MS = 90000;

function dataUrl(html) {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function mainPageHtml() {
  const filler = Array.from({ length: 25 }, (_, i) => `<a class="filler" href="https://example.com/f${i + 1}">链接${i + 1}</a>`).join('\n');
  const longText = '正文段落内容。'.repeat(750); // 5250 字符
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>快照测试页</title>
<meta name="description" content="测试描述">
<style>
  body { margin: 0; font-family: sans-serif; }
  a, button, input, select, textarea { display: inline-block; margin: 4px; padding: 4px; }
  #hidden-btn { display: none; }
  .spacer { height: 3000px; }
</style>
</head>
<body>
<h1 id="heading">快照测试标题</h1>
<nav>
  <a id="link-home" href="https://example.com/">首页</a>
  <a id="link-help" href="https://example.com/help">帮助</a>
  ${filler}
</nav>
<form id="login-form" action="https://example.com/submit" method="post">
  <input id="username" name="username" type="text" placeholder="用户名" value="初始用户" title="用户名输入框">
  <input id="password" name="password" type="password" placeholder="密码">
  <input id="remember" name="remember" type="checkbox" checked>
  <textarea id="note" name="note" placeholder="备注">备注内容</textarea>
  <select id="lang" name="lang"><option value="zh" selected>中文</option><option value="en">English</option></select>
  <button id="submit-btn" type="submit">提交</button>
</form>
<div id="clickable" onclick="void 0" title="可点击区域">点我</div>
<div id="tab1" role="tab" aria-label="标签一">标签内容</div>
<div id="editor" contenteditable="true">可编辑内容</div>
<button id="hidden-btn" type="button">隐藏按钮</button>
<input id="csrf" type="hidden" name="csrf" value="csrf-token-value">
<a id="long-href" href="https://example.com/${'p'.repeat(260)}">超长链接</a>
<p id="long-text">${longText}</p>
<div class="spacer"></div>
<script>
  document.getElementById('password').value = ${JSON.stringify(PASSWORD)};
</script>
</body>
</html>`;
}

function bulkPageHtml() {
  const buttons = Array.from({ length: 120 }, (_, i) => `<button id="bulk-${i + 1}" type="button">批量按钮${i + 1}</button>`).join('');
  const longText = '批量长文本'.repeat(1200); // 6000 字符
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>批量元素页</title></head>
<body><button id="first-btn" type="button">第一个</button>${buttons}<input type="hidden" name="csrf" value="x"><p id="bulk-text">${longText}</p></body></html>`;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

async function main() {
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 800,
    webPreferences: {
      backgroundThrottling: false,
      sandbox: true,
    },
  });
  const wc = win.webContents;
  const mainUrl = dataUrl(mainPageHtml());
  const bulkUrl = dataUrl(bulkPageHtml());

  async function injectSnapshot(args) {
    return wc.executeJavaScript(ps.buildSnapshotScriptCode(args), true);
  }

  async function loadMain() {
    await win.loadURL(mainUrl);
    await wc.executeJavaScript('new Promise(resolve => setTimeout(resolve, 30))', true);
  }

  async function readDomRefs() {
    return wc.executeJavaScript(`Array.from(document.querySelectorAll('[data-petrel-snap-ref]')).map(el => ({
      id: el.id || '',
      tag: el.tagName.toLowerCase(),
      ref: el.getAttribute('data-petrel-snap-ref'),
    }))`, true);
  }

  async function readGlobals() {
    return wc.executeJavaScript('Object.getOwnPropertyNames(window).sort()', true);
  }

  const results = [];
  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log('PASS', name);
    } catch (error) {
      results.push({ name, ok: false });
      console.error('FAIL', name, '\n ', error?.stack || error);
    }
  }

  let firstRefs = new Map();

  await test('注入脚本返回 Promise、在空闲帧执行且不新增 window 全局', async () => {
    await loadMain();
    const probe = await wc.executeJavaScript(`(async function () {
      var src = ${JSON.stringify(ps.snapshotScript.toString())};
      var before = Object.getOwnPropertyNames(window).sort().join('|');
      var idleUsed = false;
      var idle = window.requestIdleCallback;
      var promise = (new Function('return ' + src)())({ maxElements: 80, maxTextChars: 4000 });
      var isPromise = promise instanceof Promise && typeof promise.then === 'function';
      var raw = await promise;
      var after = Object.getOwnPropertyNames(window).sort().join('|');
      return {
        isPromise: isPromise,
        sameGlobals: before === after,
        idleNative: typeof idle === 'function' && /\\[native code\\]/.test(String(idle)),
        hasElements: Array.isArray(raw.elements) && raw.elements.length > 0,
        elapsedMs: raw.elapsedMs,
      };
    })()`, true);
    assert.equal(probe.isPromise, true, 'snapshotScript 应返回 Promise');
    assert.equal(probe.sameGlobals, true, '执行前后 window 自有属性集合不应变化');
    assert.equal(probe.idleNative, true, 'requestIdleCallback 应保持原生未被覆盖');
    assert.equal(probe.hasElements, true);
    assert.ok(probe.elapsedMs >= 0 && probe.elapsedMs < 200, '页面内脚本耗时异常：' + probe.elapsedMs);
    // 注入后不留下名为 snapshotScript / collect 等的全局变量。
    const leftovers = await wc.executeJavaScript(`({ snapshotScript: typeof window.snapshotScript, collect: typeof window.collect, describe: typeof window.describe })`, true);
    assert.deepEqual(leftovers, { snapshotScript: 'undefined', collect: 'undefined', describe: 'undefined' });
  });

  await test('真实页面元素采集、ref 分配与密码框无 value', async () => {
    await loadMain();
    const raw = await injectSnapshot({ maxElements: 80, maxTextChars: 4000 });
    assert.equal(raw.error, undefined);
    assert.equal(raw.title, '快照测试页');
    assert.ok(raw.url.startsWith('data:text/html'), 'url 应为当前页面地址');
    assert.equal(raw.readyState, 'complete');
    assert.deepEqual(raw.meta, { description: '测试描述', lang: 'zh-CN' });
    assert.ok(raw.text.includes('正文段落内容'));
    assert.equal(raw.text.length, 4000, '脚本侧文本截断到 4000');
    assert.ok(raw.textLength > 4000, '原文长度应大于截断上限：' + raw.textLength);
    assert.equal(raw.textClipped, true);
    assert.ok(raw.totalInteractive >= 35, '应匹配全部可交互元素：' + raw.totalInteractive);
    assert.equal(raw.elements.length <= 80, true);
    assert.equal(raw.elements.length, raw.totalInteractive, '本页可交互元素少于 80，应全部采集');
    assert.ok(raw.elementCount > 40, '元素总数应大于可交互元素数');
    assert.ok(raw.elapsedMs > 0 && raw.elapsedMs <= 50, '脚本自报耗时应在预算内：' + raw.elapsedMs);

    // 密码框永不包含 value。
    const rawPassword = raw.elements.find(el => el.name === 'password');
    assert.ok(rawPassword, '应采集到密码框');
    assert.equal(rawPassword.type, 'password');
    assert.equal('value' in rawPassword, false, '脚本原始结果中密码框不得含 value');
    assert.equal(JSON.stringify(raw).includes(PASSWORD), false, '原始结果不得包含密码明文');

    const snapshot = ps.buildSnapshot(raw, { capturedAt: Date.now() });
    assert.equal(snapshot.mode, 'full');
    assert.equal(snapshot.elements.length, raw.elements.length);
    assert.equal(JSON.stringify(snapshot).includes(PASSWORD), false, '规范化快照不得包含密码明文');
    assert.equal(snapshot.truncated.text, true, '全量模式文本应标记截断（5200+ > 4000）');
    assert.equal(snapshot.truncated.elements, false);

    const byName = name => snapshot.elements.find(el => el.name === name);
    assert.equal(byName('username').value, '初始用户');
    assert.equal(byName('username').placeholder, '用户名');
    assert.equal(byName('username').title, '用户名输入框');
    assert.equal('value' in byName('password'), false, '规范化快照中密码框不得含 value');
    assert.equal(byName('remember').checked, true);
    assert.equal(byName('remember').type, 'checkbox');
    assert.equal(byName('note').value, '备注内容');
    assert.equal(byName('note').tag, 'textarea');
    assert.equal(byName('lang').value, 'zh');
    assert.equal(byName('lang').tag, 'select');
    assert.equal(byName('csrf'), undefined, 'hidden 输入不应采集为可交互元素');

    const submitBtn = snapshot.elements.find(el => el.text === '提交' && el.tag === 'button');
    assert.ok(submitBtn, '应采集提交按钮并带 text');
    assert.equal(submitBtn.role, 'button');
    assert.equal(submitBtn.type, 'submit');

    const homeLink = snapshot.elements.find(el => el.href === 'https://example.com/');
    assert.ok(homeLink, '应采集链接与绝对 href');
    assert.equal(homeLink.text, '首页');
    assert.equal(homeLink.tag, 'a');
    const longHref = snapshot.elements.find(el => el.tag === 'a' && el.text === '超长链接');
    assert.ok(longHref);
    assert.equal(longHref.href.length, 200, 'href 截断 200');

    const clickable = snapshot.elements.find(el => el.title === '可点击区域');
    assert.ok(clickable, '应采集 onclick 元素');
    assert.equal(clickable.role, 'button');
    assert.equal(clickable.text, '点我');
    const tab = snapshot.elements.find(el => el.role === 'tab');
    assert.ok(tab, '应采集 role=tab');
    assert.equal(tab.ariaLabel, '标签一');
    const editor = snapshot.elements.find(el => el.tag === 'div' && el.text === '可编辑内容');
    assert.ok(editor, '应采集 contenteditable 元素');
    assert.equal(editor.role, 'textbox');
    const hiddenBtn = snapshot.elements.find(el => el.tag === 'button' && el.text === '隐藏按钮');
    assert.ok(hiddenBtn, '隐藏按钮仍应被采集（标记 visible=false）');
    assert.equal(hiddenBtn.visible, false);
    assert.equal(submitBtn.visible, true);

    // 表单状态聚合。
    assert.equal(snapshot.forms.length, 1, '应聚合出 1 个表单');
    const form = snapshot.forms[0];
    assert.equal(form.action, 'https://example.com/submit');
    assert.equal(form.method, 'post');
    assert.ok(form.fields.length >= 5, '表单字段应覆盖 input/textarea/select/button：' + form.fields.length);
    const formByRef = ref => form.fields.find(field => field.ref === ref);
    const usernameField = formByRef(byName('username').ref);
    assert.equal(usernameField.name, 'username');
    assert.equal(usernameField.value, '初始用户');
    assert.equal(usernameField.filled, true);
    const passwordField = formByRef(byName('password').ref);
    assert.equal(passwordField.type, 'password');
    assert.equal('value' in passwordField, false, '表单密码字段不得含 value');
    assert.equal(passwordField.filled, true, '密码框仅暴露是否已填写');
    assert.equal(JSON.stringify(form).includes(PASSWORD), false);
    const rememberField = formByRef(byName('remember').ref);
    assert.equal(rememberField.checked, true);
    assert.equal(rememberField.filled, true);
    const noteField = formByRef(byName('note').ref);
    assert.equal(noteField.value, '备注内容');
    const langField = formByRef(byName('lang').ref);
    assert.equal(langField.value, 'zh');
    const submitField = formByRef(submitBtn.ref);
    assert.ok(submitField, '提交按钮应作为表单字段出现');
    assert.equal(submitField.type, 'submit');

    // DOM 上的稳定 ref 属性：格式、唯一、数量与快照一致，序号属性存在。
    const domRefs = await readDomRefs();
    assert.equal(domRefs.length, snapshot.elements.length, 'DOM 上的 ref 数量应与快照元素数一致');
    const domRefSet = new Set(domRefs.map(item => item.ref));
    assert.equal(domRefSet.size, domRefs.length, 'ref 必须唯一');
    for (const item of domRefs) assert.match(item.ref, /^s\d+$/, 'ref 应为 s<数字> 形式：' + item.ref);
    for (const el of snapshot.elements) assert.ok(domRefSet.has(el.ref), '快照 ref 应存在于 DOM：' + el.ref);
    const seq = await wc.executeJavaScript(`document.documentElement.getAttribute('data-petrel-snap-seq')`, true);
    assert.ok(/^\d+$/.test(seq), '应记录单调序号属性');
    const maxRefNumber = Math.max(...domRefs.map(item => Number(item.ref.slice(1))));
    assert.ok(Number(seq) >= maxRefNumber, '序号属性应不小于已分配的最大编号');
    // 不影响 read_page 的 data-petrel-agent-ref 体系。
    const agentRefCount = await wc.executeJavaScript(`document.querySelectorAll('[data-petrel-agent-ref]').length`, true);
    assert.equal(agentRefCount, 0, '快照脚本不应写入 data-petrel-agent-ref');

    // scroll 对象。
    assert.equal(typeof snapshot.scroll.y, 'number');
    assert.ok(snapshot.scroll.viewportHeight > 0);
    assert.ok(snapshot.scroll.height > snapshot.scroll.viewportHeight, '长页面滚动高度应大于视口高度');

    firstRefs = new Map(domRefs.filter(item => item.id).map(item => [item.id, item.ref]));
  });

  await test('ref 稳定复用、新元素分配新编号、focus 与滚动位置', async () => {
    await loadMain();
    const raw1 = await injectSnapshot({});
    const snap1 = ps.buildSnapshot(raw1);
    const refs1 = new Map();
    const domRefs1 = await readDomRefs();
    for (const item of domRefs1) if (item.id) refs1.set(item.id, item.ref);
    const usernameRef = refs1.get('username');
    assert.ok(usernameRef, '应记录用户名输入框 ref');

    await wc.executeJavaScript(`(function () {
      document.getElementById('username').focus();
      window.scrollTo(0, 200);
      var btn = document.createElement('button');
      btn.id = 'new-btn';
      btn.type = 'button';
      btn.textContent = '新按钮';
      document.body.appendChild(btn);
      return true;
    })()`, true);
    const raw2 = await injectSnapshot({});
    const snap2 = ps.buildSnapshot(raw2);

    // 既有元素 ref 不变。
    const domRefs2 = await readDomRefs();
    const refs2 = new Map(domRefs2.filter(item => item.id).map(item => [item.id, item.ref]));
    for (const [id, ref] of refs1) {
      if (id === 'new-btn') continue;
      assert.equal(refs2.get(id), ref, '既有元素 ref 应保持稳定：' + id);
    }
    const newBtnRef = refs2.get('new-btn');
    assert.ok(/^s\d+$/.test(newBtnRef), '新元素应分配新 ref');
    assert.equal(refs1.has('new-btn'), false, '新增前不存在 new-btn 的 ref');
    const nums1 = new Set([...refs1.values()].map(ref => Number(ref.slice(1))));
    assert.equal(nums1.has(Number(newBtnRef.slice(1))), false, '新编号不得复用既有编号');

    // 焦点元素与滚动位置。
    assert.equal(snap2.focusedRef, usernameRef, 'focusedRef 应指向当前焦点元素');
    assert.ok(snap2.scroll.y >= 150, '应反映滚动位置：' + snap2.scroll.y);
    assert.ok(snap2.scroll.viewportHeight > 0);
    assert.ok(snap2.elements.some(el => el.ref === newBtnRef && el.text === '新按钮'));

    // 重复注入（无变更）时 diff 为无变化，且 ref 不再增长。
    const thirdRaw = await injectSnapshot({});
    const third = ps.buildSnapshot(thirdRaw);
    const diffStable = ps.diffSnapshots(snap2, third);
    assert.deepEqual(diffStable.added, [], '未变更时不应有新增');
    assert.deepEqual(diffStable.removed, [], '未变更时不应有移除');
    assert.deepEqual(diffStable.changed, [], '未变更时不应有变更');
    assert.equal(diffStable.drift, 0);
    assert.equal(diffStable.textChanged, false);
    const seqAfter = await wc.executeJavaScript(`document.documentElement.getAttribute('data-petrel-snap-seq')`, true);
    assert.equal(Number(seqAfter), Math.max(...domRefs2.map(item => Number(item.ref.slice(1)))), '无新元素时序号不应增长');
  });

  await test('DOM 变更后 diff 指出 added / changed / removed（真实 webContents）', async () => {
    await loadMain();
    const cache = ps.createSnapshotCache({ maxTabs: 2 });
    const key = 'tab-main';

    const first = await ps.captureDiff(wc, { cache, key });
    assert.ok(first, '首次采集应成功');
    assert.equal(first.baselineMissing, true);
    assert.equal(first.fullRefresh, true);
    assert.equal(first.diff.drift, 1);
    assert.ok(first.text.startsWith('[页面] 快照测试页'), '无基线时应输出全量摘要');
    assert.ok(first.text.includes('[元素] '));
    assert.ok(first.text.length <= ps.SUMMARY_MAX_CHARS);
    assert.equal(cache.has(key), true);

    const prevElements = first.snapshot.elements;
    const usernameRef = prevElements.find(el => el.name === 'username').ref;
    const passwordRef = prevElements.find(el => el.name === 'password').ref;
    const rememberRef = prevElements.find(el => el.name === 'remember').ref;
    const helpRef = prevElements.find(el => el.href === 'https://example.com/help').ref;
    assert.ok(usernameRef && passwordRef && rememberRef && helpRef);

    const mutate = await wc.executeJavaScript(`(function () {
      var username = document.getElementById('username');
      username.value = 'alice@example.com';
      username.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('heading').textContent = '更新后的标题';
      document.getElementById('remember').checked = false;
      document.getElementById('link-help').remove();
      var btn = document.createElement('button');
      btn.id = 'added-btn';
      btn.type = 'button';
      btn.textContent = '新增提交';
      document.body.appendChild(btn);
      return true;
    })()`, true);
    assert.equal(mutate, true);

    const second = await ps.captureDiff(wc, { cache, key });
    assert.ok(second);
    assert.equal(second.baselineMissing, false);
    assert.equal(second.fullRefresh, false, '小幅变更不应触发全量刷新：drift=' + second.diff.drift);
    assert.ok(second.diff.drift > 0 && second.diff.drift < 0.5);
    assert.equal(second.diff.textChanged, true, '标题文本变化应反映为 textChanged');
    assert.equal(second.diff.titleChanged, false);
    assert.equal(second.diff.urlChanged, false);
    assert.equal(second.diff.added.length, 1, '应指出 1 个新增元素');
    assert.equal(second.diff.added[0].tag, 'button');
    assert.equal(second.diff.added[0].text, '新增提交');
    assert.deepEqual(second.diff.removed, [helpRef], '应指出被移除的帮助链接 ref');
    assert.deepEqual(second.diff.invalidRefs, [helpRef]);
    const changedMap = Object.fromEntries(second.diff.changed.map(item => [item.ref, item.fields]));
    assert.deepEqual(changedMap[usernameRef], ['value'], '用户名输入变化应标记 value');
    assert.deepEqual(changedMap[rememberRef], ['checked'], '复选框取消勾选应标记 checked');
    assert.equal(changedMap[passwordRef] === undefined || !changedMap[passwordRef].includes('value'), true);
    assert.equal(JSON.stringify(second).includes(PASSWORD), false, 'diff 结果同样不得含密码明文');

    assert.ok(second.text.startsWith('[变化] 增1 删1 改2'), '紧凑 diff 头：' + second.text.split('\n')[0]);
    assert.ok(second.text.includes('[新增] '));
    assert.ok(second.text.includes('"新增提交"'));
    assert.ok(second.text.includes('[变更] '));
    assert.ok(second.text.includes(usernameRef + '[value]'));
    assert.ok(second.text.includes(rememberRef + '[checked]'));
    assert.ok(second.text.includes('[移除] ' + helpRef));
    assert.ok(second.text.length <= ps.DIFF_MAX_CHARS, '紧凑 diff 受 600 字符上限约束：' + second.text.length);
    assert.ok(second.summary.startsWith('[页面] 快照测试页'));
    console.log('  diff 文本:', second.text.replace(/\n/g, ' / '));
    console.log('  drift =', second.diff.drift, '文本', second.text.length, '字符');

    // 无变化时紧凑 diff 为全 0。
    const third = await ps.captureDiff(wc, { cache, key });
    assert.equal(third.fullRefresh, false);
    assert.deepEqual(third.diff.added, []);
    assert.deepEqual(third.diff.removed, []);
    assert.deepEqual(third.diff.changed, []);
    assert.ok(third.text.startsWith('[变化] 增0 删0 改0 drift=0.00'));

    // URL 变化（hash）→ urlChanged 且 fullRefresh，text 回到全量摘要。
    await wc.executeJavaScript(`location.hash = '#step2'; true`, true);
    await new Promise(resolve => setTimeout(resolve, 60));
    const currentUrl = await wc.executeJavaScript('location.href', true);
    if (currentUrl.includes('#step2')) {
      const fourth = await ps.captureDiff(wc, { cache, key });
      assert.equal(fourth.diff.urlChanged, true, 'hash 变化应反映为 urlChanged');
      assert.equal(fourth.fullRefresh, true);
      assert.equal(fourth.diff.fullRefresh, true);
      assert.deepEqual(fourth.diff.invalidRefs, third.snapshot.elements.map(el => el.ref));
      assert.ok(fourth.text.startsWith('[页面] 快照测试页'), '全量刷新时 text 应为全量摘要');
      console.log('  URL 变化路径：location.hash 生效，fullRefresh=true，失效 ref', fourth.diff.invalidRefs.length, '个');
    } else {
      // 环境不支持 data: URL 的 hash 变化时，退回“整体替换 DOM”触发全量刷新。
      await wc.executeJavaScript(`(function () {
        document.body.innerHTML = '';
        for (var i = 0; i < 4; i++) {
          var b = document.createElement('button');
          b.type = 'button';
          b.textContent = '全新按钮' + i;
          document.body.appendChild(b);
        }
        return true;
      })()`, true);
      const fourth = await ps.captureDiff(wc, { cache, key });
      assert.equal(fourth.fullRefresh, true, '整体替换 DOM 应触发全量刷新');
      assert.ok(fourth.text.startsWith('[页面] 快照测试页'));
      console.log('  URL 变化路径不可用，已改用整体 DOM 替换验证 fullRefresh=true, drift =', fourth.diff.drift);
    }

    // 第三个标签写入后淘汰最久未用的 tab-main（LRU=2）。
    const cache2 = ps.createSnapshotCache({ maxTabs: 2 });
    await ps.captureDiff(wc, { cache: cache2, key: 'tab-1' });
    await ps.captureDiff(wc, { cache: cache2, key: 'tab-2' });
    assert.deepEqual(cache2.keys(), ['tab-1', 'tab-2']);
    await ps.captureDiff(wc, { cache: cache2, key: 'tab-1' });
    await ps.captureDiff(wc, { cache: cache2, key: 'tab-3' });
    assert.deepEqual(cache2.keys(), ['tab-1', 'tab-3']);
  });

  await test('重复注入 20 次无全局/属性泄漏', async () => {
    await loadMain();
    await injectSnapshot({}); // 预热 + 建立 ref 基线
    await new Promise(resolve => setTimeout(resolve, 40));
    const globalsBefore = await readGlobals();
    const domBefore = await readDomRefs();
    const seqBefore = await wc.executeJavaScript(`document.documentElement.getAttribute('data-petrel-snap-seq')`, true);
    const refsBefore = domBefore.filter(item => item.id).map(item => item.id + '=' + item.ref).sort();

    const snapshots = [];
    for (let i = 0; i < 20; i += 1) {
      const raw = await injectSnapshot({ maxElements: 80, maxTextChars: 4000 });
      snapshots.push(ps.buildSnapshot(raw));
    }
    await new Promise(resolve => setTimeout(resolve, 120));
    const globalsAfter = await readGlobals();
    const domAfter = await readDomRefs();
    const seqAfter = await wc.executeJavaScript(`document.documentElement.getAttribute('data-petrel-snap-seq')`, true);

    const addedGlobals = globalsAfter.filter(name => !globalsBefore.includes(name));
    const removedGlobals = globalsBefore.filter(name => !globalsAfter.includes(name));
    assert.deepEqual(addedGlobals, [], '重复注入后不应新增 window 全局：' + addedGlobals.join(','));
    assert.deepEqual(removedGlobals, [], '重复注入后不应删除 window 全局：' + removedGlobals.join(','));
    assert.equal(seqAfter, seqBefore, '无新元素时序号属性不应变化');
    assert.equal(domAfter.length, domBefore.length, 'DOM 上 ref 属性数量不应增长');
    const refsAfter = domAfter.filter(item => item.id).map(item => item.id + '=' + item.ref).sort();
    assert.deepEqual(refsAfter, refsBefore, '重复注入不应改变既有元素的 ref');
    for (let i = 1; i < snapshots.length; i += 1) {
      assert.equal(snapshots[i].elements.length, snapshots[0].elements.length, '每次注入采集的元素数应一致');
      assert.deepEqual(snapshots[i].elements.map(el => el.ref), snapshots[0].elements.map(el => el.ref), '每次注入的 ref 序列应一致');
    }
    assert.equal(JSON.stringify(snapshots).includes(PASSWORD), false, '任何一次快照都不得包含密码明文');
  });

  await test('单次遍历耗时 p95 ≤ 50ms', async () => {
    await loadMain();
    const code = ps.buildSnapshotScriptCode({ maxElements: 80, maxTextChars: 4000 });
    for (let i = 0; i < 3; i += 1) await wc.executeJavaScript(code, true); // 预热
    const roundtrip = [];
    const inPage = [];
    for (let i = 0; i < 30; i += 1) {
      const started = performance.now();
      const raw = await wc.executeJavaScript(code, true);
      roundtrip.push(performance.now() - started);
      inPage.push(Number(raw.elapsedMs) || 0);
      assert.ok(raw.elements.length > 0);
    }
    roundtrip.sort((a, b) => a - b);
    inPage.sort((a, b) => a - b);
    const stats = {
      roundtripMin: round2(roundtrip[0]),
      roundtripMedian: round2(percentile(roundtrip, 0.5)),
      roundtripP95: round2(percentile(roundtrip, 0.95)),
      roundtripMax: round2(roundtrip[roundtrip.length - 1]),
      inPageMin: round2(inPage[0]),
      inPageMedian: round2(percentile(inPage, 0.5)),
      inPageP95: round2(percentile(inPage, 0.95)),
      inPageMax: round2(inPage[inPage.length - 1]),
    };
    console.log('  快照耗时（30 次，页面约 40 个可交互元素，含空闲帧等待）:', JSON.stringify(stats));
    assert.ok(stats.inPageP95 <= 50, '页面内脚本耗时 p95 应 ≤50ms：' + stats.inPageP95);
    assert.ok(stats.roundtripP95 <= 50, 'executeJavaScript 往返耗时 p95 应 ≤50ms：' + stats.roundtripP95);
  });

  await test('元素上限 80、长文本截断、摘要与紧凑 diff 上限', async () => {
    await win.loadURL(bulkUrl);
    await wc.executeJavaScript('new Promise(resolve => setTimeout(resolve, 40))', true);
    // 显式传入超过上限的参数，脚本内部与 buildSnapshot 都应钳制。
    const raw = await injectSnapshot({ maxElements: 999, maxTextChars: 99999, idleTimeout: 120 });
    assert.equal(raw.elements.length, 80, '脚本侧硬上限 80 个元素');
    assert.ok(raw.totalInteractive >= 120, 'totalInteractive 应反映页面全部匹配元素：' + raw.totalInteractive);
    assert.equal(raw.elements.some(el => el.name === 'csrf'), false, 'hidden 输入不应占用元素名额');
    assert.ok(raw.text.length <= 20000);
    assert.ok(raw.textLength > 4000, '批量页文本应超过 4000 字符：' + raw.textLength);
    assert.equal(raw.elements.every(el => /^s\d+$/.test(el.ref)), true);
    const unique = new Set(raw.elements.map(el => el.ref));
    assert.equal(unique.size, 80, 'ref 必须唯一');
    assert.equal(raw.elements[0].ref, 's1', '新页面首个元素编号从 s1 开始');

    const full = ps.buildSnapshot(raw);
    assert.equal(full.mode, 'full');
    assert.equal(full.elements.length, 80);
    assert.equal(full.text.length, 4000);
    assert.deepEqual(full.truncated, { text: true, elements: true });
    assert.equal(full.stats.totalInteractive, raw.totalInteractive);

    const summary = ps.buildSnapshot(raw, { mode: 'summary' });
    assert.equal(summary.elements.length, 40);
    assert.equal(summary.text.length, 1200);
    assert.deepEqual(summary.truncated, { text: true, elements: true });
    assert.equal(summary.stats.totalInteractive, raw.totalInteractive);

    const summaryText = ps.formatSummary(full);
    assert.ok(summaryText.startsWith('[页面] 批量元素页'));
    assert.ok(summaryText.includes('[元素] 80个'));
    assert.ok(summaryText.length <= 2400, '摘要 ≤2400 字符：' + summaryText.length);

    const diff = ps.diffSnapshots(
      ps.buildSnapshot({ ...raw, url: 'https://example.com/old', elements: raw.elements.slice(0, 10) }),
      full
    );
    const diffText = ps.compactDiff(diff);
    assert.ok(diffText.length <= 600, '紧凑 diff ≤600 字符：' + diffText.length);
    assert.ok(diffText.length > 0);
    console.log('  批量页摘要长度', summaryText.length, '字符；紧凑 diff 长度', diffText.length, '字符（drift =', diff.drift, '）');
  });

  await test('clearSnapshotRefsScript / clearSnapshotRefs 释放页面 ref 与缓存', async () => {
    await win.loadURL(mainUrl);
    await wc.executeJavaScript('new Promise(resolve => setTimeout(resolve, 30))', true);
    const raw = await injectSnapshot({});
    assert.ok(raw.elements.length > 0);
    const before = await wc.executeJavaScript(`({
      refs: document.querySelectorAll('[data-petrel-snap-ref]').length,
      seq: document.documentElement.hasAttribute('data-petrel-snap-seq'),
    })`, true);
    assert.ok(before.refs > 0);
    assert.equal(before.seq, true);

    const cache = ps.createSnapshotCache({ maxTabs: 2 });
    cache.set('cleanup-key', { id: 'dummy' });
    const cleared = await ps.clearSnapshotRefs(wc, { cache, key: 'cleanup-key' });
    assert.equal(cleared.cleared, before.refs, '应清理全部 ref 属性');
    assert.equal(cache.has('cleanup-key'), false, '清理 ref 应同时使缓存失效');
    const after = await wc.executeJavaScript(`({
      refs: document.querySelectorAll('[data-petrel-snap-ref]').length,
      seq: document.documentElement.hasAttribute('data-petrel-snap-seq'),
      agentRefs: document.querySelectorAll('[data-petrel-agent-ref]').length,
    })`, true);
    assert.deepEqual(after, { refs: 0, seq: false, agentRefs: 0 });

    // 清理后重新采集：编号从头开始，所有元素重新分配 ref。
    const rawAgain = await injectSnapshot({});
    assert.equal(rawAgain.elements.length, raw.elements.length);
    assert.equal(rawAgain.elements[0].ref, 's1', '清理后重新从 s1 开始编号');
    const seqAgain = await wc.executeJavaScript(`document.documentElement.getAttribute('data-petrel-snap-seq')`, true);
    assert.ok(/^\d+$/.test(seqAgain));
    // 直接注入 clearSnapshotRefsScript（页面侧脚本）也应可用。
    const direct = await wc.executeJavaScript('(' + ps.clearSnapshotRefsScript.toString() + ')()', true);
    assert.ok(direct.cleared > 0);
    const refsAfterDirect = await wc.executeJavaScript(`document.querySelectorAll('[data-petrel-snap-ref]').length`, true);
    assert.equal(refsAfterDirect, 0);
  });

  if (!win.isDestroyed()) win.destroy();
  const failed = results.filter(item => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项测试通过`);
  return failed.length ? 1 : 0;
}

const guard = setTimeout(() => {
  console.error('page-snapshot-electron: 超过 ' + HARD_TIMEOUT_MS + 'ms 未完成，强制退出');
  app.exit(2);
}, HARD_TIMEOUT_MS);

app.whenReady().then(async () => {
  let code = 1;
  try {
    code = await main();
  } catch (error) {
    console.error('测试初始化失败', error?.stack || error);
    code = 1;
  } finally {
    clearTimeout(guard);
  }
  app.exit(code);
});
