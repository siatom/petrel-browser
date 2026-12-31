const { ipcRenderer } = require('electron');

if (process.isMainFrame) {
  window.addEventListener('submit', event => {
    if (!event.isTrusted || !navigator.userActivation.isActive || !window.isSecureContext ||
        !(event.target instanceof HTMLFormElement)) return;
    const method = event.submitter?.hasAttribute('formmethod') ? event.submitter.formMethod : event.target.method;
    if (method !== 'post') return;
    const action = event.submitter?.hasAttribute('formaction') ? event.submitter.formAction : event.target.action;
    if (URL.parse(action || location.href, location.href)?.origin !== location.origin) return;
    const inputs = Array.from(event.target.elements).filter(input => input instanceof HTMLInputElement && !input.matches(':disabled'));
    const hasAutocomplete = (input, token) => input.autocomplete.split(/\s+/).includes(token);
    const candidates = inputs.filter(input => input.type === 'password' && input.value &&
      !hasAutocomplete(input, 'new-password') && !hasAutocomplete(input, 'one-time-code'));
    if (candidates.length !== 1 || inputs.some(input => input.type === 'password' && hasAutocomplete(input, 'new-password'))) return;
    const password = candidates[0];
    const account = inputs.find(input => hasAutocomplete(input, 'username')) ??
      inputs.slice(0, inputs.indexOf(password)).findLast(input => ['email', 'text', 'tel'].includes(input.type));
    ipcRenderer.send('password:offer', { username: account?.value ?? '', password: password.value });
  }, { capture: true });

  if (location.protocol === 'http:' || location.protocol === 'https:') initAutofill();
}

function initAutofill() {
  let i18nMessages = null;
  function resetI18nMessages() { i18nMessages = null; }
  function t(key, vars) {
    if (!i18nMessages) {
      try { i18nMessages = ipcRenderer.sendSync('i18n:sync') || {}; } catch { i18nMessages = {}; }
    }
    let text = i18nMessages[key] ?? key;
    if (vars) text = text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
    return text;
  }
  ipcRenderer.on('i18n:changed', resetI18nMessages);

  const HOST_ID = 'petrel-password-autofill';
  const USERNAME_HINT = /(?:^|[\s_-])(?:user(?:name)?|email|e-mail|login|account|identifier|phone|mobile|tel)(?:$|[\s_-])|账号|帐号|用户名|邮箱|手机/i;
  const KEY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="15.5" r="3.5"/><path d="m10 13 8.5-8.5"/><path d="m15 8 2.5 2.5"/><path d="m18 5 2 2"/></svg>';

  let host;
  let shadow;
  let panel;
  let titleEl;
  let listEl;
  let current = null;
  let suppressFocus = false;
  let listRequestId = 0;
  let autoFillRequestId = 0;
  let autoFillDone = false;
  let userInteracted = false;

  function isVisible(element) {
    if (!(element instanceof Element) || !element.isConnected) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function autocompleteTokens(input) {
    return (input.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).filter(Boolean);
  }

  function isNewPassword(input) {
    return autocompleteTokens(input).includes('new-password');
  }

  function isDisabled(input) {
    return input.disabled || input.readOnly || input.matches(':disabled');
  }

  function isEligiblePassword(input) {
    return input instanceof HTMLInputElement && input.type === 'password' && !isDisabled(input) &&
      isVisible(input) && !isNewPassword(input) && !autocompleteTokens(input).includes('one-time-code');
  }

  function isUsernameField(input) {
    if (!(input instanceof HTMLInputElement) || isDisabled(input) || !isVisible(input)) return false;
    if (!['text', 'email', 'tel'].includes(input.type)) return false;
    const tokens = autocompleteTokens(input);
    if (tokens.includes('username') || tokens.includes('email')) return true;
    if (input.type === 'email') return true;
    const hint = [input.name, input.id, input.placeholder, input.getAttribute('aria-label')].filter(Boolean).join(' ');
    return USERNAME_HINT.test(hint);
  }

  function hasVisibleNewPassword(scope) {
    return Array.from(scope.querySelectorAll('input[type="password"]')).some(input => isNewPassword(input) && isVisible(input));
  }

  // 无 form 包裹时，向上找到最近的、规模可控的表单容器（避免把整页其他表单算进来）。
  function fieldScope(input) {
    const form = input.form ?? input.closest('form');
    if (form) return form;
    let container = input.parentElement;
    let best = container ?? document;
    while (container && container !== document.body && container !== document.documentElement) {
      const visibleInputs = Array.from(container.querySelectorAll('input')).filter(isVisible);
      if (visibleInputs.length > 8) break;
      best = container;
      container = container.parentElement;
    }
    return best;
  }

  // 登录表单内应只有一个可见密码框，且不能包含可见的新密码框（注册、改密场景跳过）。
  function loginPasswordField(scope) {
    const all = Array.from(scope.querySelectorAll('input[type="password"]'));
    if (all.some(input => isNewPassword(input) && isVisible(input))) return null;
    const visible = all.filter(isEligiblePassword);
    return visible.length === 1 ? visible[0] : null;
  }

  function findUsernameIn(scope, password) {
    const inputs = Array.from(scope.querySelectorAll('input')).filter(input =>
      input instanceof HTMLInputElement && !isDisabled(input) && isVisible(input));
    const index = inputs.indexOf(password);
    const before = index >= 0 ? inputs.slice(0, index) : inputs;
    return before.findLast(input => autocompleteTokens(input).includes('username')) ??
      before.findLast(input => isUsernameField(input)) ?? null;
  }

  function findUsernameForPassword(password) {
    const form = password.form ?? password.closest('form');
    if (form) return findUsernameIn(form, password);
    return findUsernameIn(fieldScope(password), password) ?? findUsernameIn(document, password);
  }

  function findPasswordForUsername(username) {
    const form = username.form ?? username.closest('form');
    if (form) return loginPasswordField(form);
    return loginPasswordField(fieldScope(username));
  }

  function resolveTrigger(target) {
    if (!(target instanceof HTMLInputElement) || isDisabled(target) || !isVisible(target)) return null;
    if (target.type === 'password') {
      if (!isEligiblePassword(target)) return null;
      const scope = fieldScope(target);
      if (loginPasswordField(scope) !== target) return null;
      return { anchor: target, username: findUsernameForPassword(target), password: target };
    }
    if (!isUsernameField(target)) return null;
    const scope = fieldScope(target);
    if (hasVisibleNewPassword(scope)) return null;
    const password = findPasswordForUsername(target);
    if (!password) {
      // 多步登录：尚无密码框时，仅对显式标记为用户名/邮箱的输入框给出建议。
      const tokens = autocompleteTokens(target);
      if (!tokens.includes('username') && !tokens.includes('email')) return null;
      const visiblePasswords = Array.from(scope.querySelectorAll('input[type="password"]')).filter(isVisible);
      if (visiblePasswords.length) return null;
    }
    return { anchor: target, username: target, password };
  }

  function findLoginPassword() {
    const fields = Array.from(document.querySelectorAll('input[type="password"]')).filter(isEligiblePassword);
    for (const field of fields) {
      if (loginPasswordField(fieldScope(field)) === field) return field;
    }
    return null;
  }

  function hostOf(origin) {
    try { return new URL(origin).host; } catch { return origin; }
  }

  function ensureUi() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .panel { position: fixed; box-sizing: border-box; max-width: calc(100vw - 16px); max-height: min(320px, calc(100vh - 16px)); overflow-y: auto; padding: 6px; border: 1px solid rgba(15, 23, 42, .12); border-radius: 10px; background: #ffffff; color: #1f2937; box-shadow: 0 10px 30px rgba(15, 23, 42, .18), 0 2px 6px rgba(15, 23, 42, .08); font: 13px/1.45 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; text-align: left; pointer-events: auto; }
      .panel[hidden] { display: none !important; }
      .title { padding: 4px 8px 6px; font-size: 11px; font-weight: 600; letter-spacing: .02em; color: #6b7280; user-select: none; }
      .list { display: grid; gap: 2px; }
      .item { display: flex; align-items: center; gap: 9px; width: 100%; box-sizing: border-box; padding: 7px 8px; border-radius: 7px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: default; user-select: none; }
      .item:hover, .item[aria-selected="true"] { background: rgba(33, 175, 153, .12); }
      .icon { flex: none; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 7px; background: rgba(33, 175, 153, .14); color: #128a78; }
      .icon svg { display: block; width: 15px; height: 15px; }
      .text { min-width: 0; display: grid; gap: 1px; }
      .primary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; font-size: 13px; }
      .secondary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: #6b7280; }
      @media (prefers-color-scheme: dark) {
        .panel { background: #232a27; color: #e6ece9; border-color: rgba(255, 255, 255, .14); box-shadow: 0 10px 30px rgba(0, 0, 0, .5); }
        .title, .secondary { color: #9aa8a2; }
        .item:hover, .item[aria-selected="true"] { background: rgba(33, 175, 153, .22); }
        .icon { background: rgba(33, 175, 153, .22); color: #5fd3c0; }
      }
    `;
    panel = document.createElement('div');
    panel.className = 'panel';
    panel.hidden = true;
    panel.setAttribute('role', 'listbox');
    titleEl = document.createElement('div');
    titleEl.className = 'title';
    listEl = document.createElement('div');
    listEl.className = 'list';
    panel.append(titleEl, listEl);
    panel.addEventListener('mousedown', event => {
      const item = event.target instanceof Element ? event.target.closest('.item') : null;
      if (!item || !current) return;
      event.preventDefault();
      const entry = current.entries[Number(item.dataset.index)];
      if (entry) choose(entry);
    });
    shadow.append(style, panel);
    document.documentElement.appendChild(host);
  }

  function hide() {
    if (panel && !panel.hidden) panel.hidden = true;
    current = null;
    listRequestId++;
  }

  function render() {
    if (!current) return;
    titleEl.textContent = t('passwords.autofill.title');
    listEl.textContent = '';
    current.entries.forEach((entry, index) => {
      const item = document.createElement('div');
      item.className = 'item';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(index === current.selected));
      item.dataset.index = String(index);
      const primary = entry.username || t('passwords.usernameEmpty');
      const origin = hostOf(entry.origin);
      item.title = t('passwords.autofill.itemLabel', { username: primary, origin });
      const icon = document.createElement('span');
      icon.className = 'icon';
      icon.innerHTML = KEY_ICON;
      const text = document.createElement('span');
      text.className = 'text';
      const name = document.createElement('span');
      name.className = 'primary';
      name.textContent = primary;
      const site = document.createElement('span');
      site.className = 'secondary';
      site.textContent = origin;
      text.append(name, site);
      item.append(icon, text);
      listEl.appendChild(item);
    });
  }

  function select(index) {
    if (!current?.entries.length) return;
    const next = (index + current.entries.length) % current.entries.length;
    current.selected = next;
    Array.from(listEl.children).forEach((item, position) => item.setAttribute('aria-selected', String(position === next)));
    const item = listEl.children[next];
    if (!item) return;
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < panel.scrollTop) panel.scrollTop = top;
    else if (bottom > panel.scrollTop + panel.clientHeight) panel.scrollTop = bottom - panel.clientHeight;
  }

  function position() {
    if (!current || !panel || panel.hidden) return;
    const rect = current.anchor.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) { hide(); return; }
    const margin = 6;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.max(240, Math.min(Math.max(rect.width, 280), 360, viewportWidth - 16));
    panel.style.width = width + 'px';
    const height = panel.getBoundingClientRect().height;
    let left = rect.left;
    if (left + width > viewportWidth - 8) left = viewportWidth - width - 8;
    left = Math.max(8, left);
    let top = rect.bottom + margin;
    if (top + height > viewportHeight - 8 && rect.top - margin - height >= 8) top = rect.top - margin - height;
    top = Math.max(8, Math.min(top, viewportHeight - height - 8));
    panel.style.left = Math.round(left) + 'px';
    panel.style.top = Math.round(top) + 'px';
  }

  async function openFor(anchor) {
    const id = ++listRequestId;
    let entries;
    try { entries = await ipcRenderer.invoke('password:autofill-list'); } catch { return; }
    if (id !== listRequestId || !anchor.isConnected || !isVisible(anchor)) return;
    if (!Array.isArray(entries) || !entries.length) { hide(); return; }
    ensureUi();
    current = { anchor, entries, selected: 0 };
    render();
    panel.hidden = false;
    position();
  }

  function setValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, value); else input.value = value;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: value }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function fillEntry(entry, fields) {
    let credential = null;
    try { credential = await ipcRenderer.invoke('password:autofill-fill', entry.id); } catch { credential = null; }
    const username = fields.username?.isConnected && isVisible(fields.username) ? fields.username : null;
    const password = fields.password?.isConnected && isVisible(fields.password) ? fields.password : null;
    if (!credential || typeof credential.password !== 'string' || (!username && !password)) {
      hide();
      return false;
    }
    suppressFocus = true;
    try {
      if (username && credential.username) {
        username.focus({ preventScroll: true });
        setValue(username, credential.username);
      }
      if (password) {
        password.focus({ preventScroll: true });
        setValue(password, credential.password);
      }
    } finally {
      hide();
      setTimeout(() => { suppressFocus = false; }, 0);
    }
    return true;
  }

  function choose(entry) {
    if (!current) return;
    const anchor = current.anchor;
    const fields = anchor.type === 'password'
      ? { username: findUsernameForPassword(anchor), password: anchor }
      : { username: anchor, password: findPasswordForUsername(anchor) };
    hide();
    void fillEntry(entry, fields);
  }

  function isEditable(element) {
    return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element?.isContentEditable === true;
  }

  async function attemptAutoFill() {
    if (autoFillDone || userInteracted) return;
    const password = findLoginPassword();
    if (!password || password.value) return;
    if (document.activeElement instanceof HTMLElement && isEditable(document.activeElement)) return;
    const username = findUsernameForPassword(password);
    const id = ++autoFillRequestId;
    let entries;
    try { entries = await ipcRenderer.invoke('password:autofill-list'); } catch { return; }
    if (id !== autoFillRequestId || autoFillDone || userInteracted) return;
    if (!Array.isArray(entries)) return;
    if (entries.length !== 1) {
      if (entries.length > 1) autoFillDone = true;
      return;
    }
    if (!password.isConnected || !isVisible(password) || password.value) return;
    if (await fillEntry(entries[0], { username, password })) autoFillDone = true;
  }

  function scheduleAutoFill() {
    if (autoFillDone) return;
    setTimeout(() => { void attemptAutoFill(); }, 150);
  }

  document.addEventListener('focusin', event => {
    if (suppressFocus || document.documentElement.hasAttribute('data-petrel-agent-fill')) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (host && event.composedPath().includes(host)) return;
    const trigger = resolveTrigger(target);
    if (!trigger) {
      if (current) hide();
      return;
    }
    if (current?.anchor === trigger.anchor) return;
    void openFor(trigger.anchor);
  }, true);

  document.addEventListener('focusout', event => {
    if (!current || event.target !== current.anchor) return;
    const next = event.relatedTarget;
    if (next === current.anchor || (host && next instanceof Node && host.contains(next))) return;
    setTimeout(() => {
      if (current && document.activeElement !== current.anchor) hide();
    }, 0);
  }, true);

  document.addEventListener('pointerdown', event => {
    if (!current) return;
    const path = event.composedPath();
    if ((host && path.includes(host)) || path.includes(current.anchor)) return;
    hide();
  }, true);

  window.addEventListener('keydown', event => {
    if (!current || event.isComposing) return;
    const key = event.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      event.stopImmediatePropagation();
      select(current.selected + (key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (key === 'Enter') {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const entry = current.entries[current.selected] ?? current.entries[0];
      if (entry) choose(entry);
      return;
    }
    if (key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      hide();
      return;
    }
    if (key === 'Tab') { hide(); return; }
    if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) hide();
  }, true);

  window.addEventListener('scroll', event => {
    if (!current) return;
    if (host && event.composedPath().includes(host)) return;
    hide();
  }, true);
  window.addEventListener('resize', () => { if (current) hide(); });
  window.addEventListener('blur', () => { if (current) hide(); });

  for (const type of ['pointerdown', 'keydown', 'touchstart']) {
    window.addEventListener(type, event => { if (event.isTrusted) userInteracted = true; }, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleAutoFill, { once: true });
  } else {
    scheduleAutoFill();
  }
  window.addEventListener('load', scheduleAutoFill, { once: true });
  setTimeout(() => { void attemptAutoFill(); }, 1200);
}
