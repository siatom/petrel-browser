const { bookmarkIcon } = require('./bookmark-html');
const { net } = require('electron');
const { t } = require('./i18n');

// 主体页面和图标都可能由当前网页声明，限制单页最多尝试的图标来源数量。
const MAX_ICON_SOURCES = 8;
const MAX_CONCURRENT_REQUESTS = 6;

async function readIconPage(profile, url, httpUrl) {
  // 图标读取不需要页面登录态，显式忽略 Cookie 与会话凭据，避免页面借用户登录态发起跨域请求。
  const request = net.request({ url, session: profile, redirect: 'manual', credentials: 'omit' });
  let target = url;
  let redirects = 0;
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => { reject(new Error(t('icons.error.timeout'))); request.abort(); }, 6000);
      request.on('redirect', (_status, _method, destination) => {
        const next = httpUrl(destination);
        if (!next || ++redirects > 10) {
          reject(new Error(t('icons.error.redirect')));
          request.abort();
          return;
        }
        target = next;
        request.followRedirect();
      });
      request.once('error', reject);
      request.once('response', response => {
        const limit = 2 * 1024 * 1024;
        if (response.statusCode < 200 || response.statusCode >= 300 ||
            !/^(text\/html|application\/xhtml\+xml)\b/i.test(response.headers['content-type']?.toString() ?? '') ||
            Number(response.headers['content-length']) > limit) {
          reject(new Error(t('icons.error.declaration')));
          request.abort();
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > limit) {
            reject(new Error(t('icons.error.tooLarge')));
            request.abort();
            return;
          }
          chunks.push(chunk);
        });
        response.once('error', reject);
        response.once('end', () => resolve({ target, html: Buffer.concat(chunks).toString('utf8') }));
      });
      request.end();
    });
  } catch {
    return { target, html: '' };
  } finally {
    clearTimeout(timer);
  }
}

async function downloadIcon(profile, source) {
  const image = await profile.fetch(source, { credentials: 'omit', signal: AbortSignal.timeout(4000) });
  const type = image.headers.get('content-type')?.split(';')[0].trim();
  const limit = 512 * 1024;
  if (!image.ok || !/^image\/[\w.+-]+$/i.test(type) || Number(image.headers.get('content-length')) > limit) {
    await image.body?.cancel();
    throw new Error(t('icons.error.invalid'));
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of image.body) {
    size += chunk.length;
    if (size > limit) throw new Error(t('icons.error.iconTooLarge'));
    chunks.push(chunk);
  }
  if (!size) throw new Error(t('icons.error.empty'));
  return 'data:' + type + ';base64,' + Buffer.concat(chunks).toString('base64');
}

function createIconLoader(profile, httpUrl) {
  const pending = new Map();
  const resolved = new Map();
  let activeRequests = 0;
  const requestQueue = [];

  // 图标抓取跨标签页、书签共享同一个并发上限，防止页面批量声明图标压垮网络与主进程。
  function limited(task) {
    return new Promise((resolve, reject) => {
      const finish = () => {
        activeRequests--;
        while (activeRequests < MAX_CONCURRENT_REQUESTS && requestQueue.length) requestQueue.shift()();
      };
      const start = () => {
        activeRequests++;
        let promise;
        try {
          promise = Promise.resolve(task());
        } catch (error) {
          finish();
          reject(error);
          return;
        }
        promise.then(value => {
          finish();
          resolve(value);
        }, error => {
          finish();
          reject(error);
        });
      };
      if (activeRequests < MAX_CONCURRENT_REQUESTS) start();
      else requestQueue.push(start);
    });
  }

  function remember(key, icon) {
    resolved.delete(key);
    resolved.set(key, icon);
    if (resolved.size > 256) resolved.delete(resolved.keys().next().value);
  }

  function load(source) {
    if (source.startsWith('data:')) return Promise.resolve(source);
    if (!pending.has(source)) {
      pending.set(source, limited(() => downloadIcon(profile, source)).finally(() => pending.delete(source)));
    }
    return pending.get(source);
  }

  async function loadIcons(tab, origin, sources, dark = false) {
    const fallback = origin + '/favicon.ico';
    const icons = [];
    const seen = new Set();
    for (const source of Array.isArray(sources) ? sources : []) {
      const icon = bookmarkIcon(source, undefined, httpUrl);
      if (!icon || seen.has(icon)) continue;
      seen.add(icon);
      icons.push(icon);
      if (icons.length >= MAX_ICON_SOURCES) break;
    }
    if (!icons.length) icons.push(fallback);
    const key = JSON.stringify(icons);
    if (tab.iconRequest?.key === key && tab.iconRequest.dark === dark) return tab.iconRequest.favicon;
    const known = resolved.get(key);
    if (known) {
      tab.iconRequest = { key, dark, favicon: known };
      return known;
    }
    const request = { key, dark, favicon: undefined };
    tab.iconRequest = request;
    for (let index = 0; index < icons.length; index += 4) {
      const batch = icons.slice(index, index + 4);
      const icon = await Promise.any(batch.map(load)).catch(() => undefined);
      if (tab.iconRequest !== request) return;
      if (icon) {
        request.favicon = icon;
        remember(key, icon);
        return icon;
      }
    }
    if (!icons.includes(fallback)) {
      const icon = await load(fallback).catch(() => undefined);
      if (tab.iconRequest !== request) return;
      if (icon) {
        request.favicon = icon;
        remember(key, icon);
        return icon;
      }
    }
    tab.iconRequest = undefined;
  }

  async function loadPageIcon(value, dark) {
    const url = httpUrl(value);
    if (!url) return;
    let target = url;
    const sources = [];
    try {
      const page = await limited(() => readIconPage(profile, url, httpUrl));
      target = page.target;
      const { parse } = await import('parse5');
      const document = parse(page.html);
      const html = document.childNodes.find(node => node.tagName === 'html');
      const head = html?.childNodes.find(node => node.tagName === 'head');
      const links = head?.childNodes.filter(node => node.tagName === 'link') ?? [];
      const baseNode = head?.childNodes.find(node => node.tagName === 'base' && node.attrs.some(attr => attr.name === 'href'));
      const base = bookmarkIcon(baseNode?.attrs.find(attr => attr.name === 'href')?.value, target, httpUrl) || target;
      const themed = [];
      for (const link of links) {
        const attrs = Object.fromEntries(link.attrs.map(attr => [attr.name, attr.value]));
        if (!attrs.rel?.toLowerCase().split(/\s+/).includes('icon')) continue;
        const media = attrs.media?.trim();
        const scheme = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i.exec(media ?? '');
        if (media && (!scheme || (scheme[1].toLowerCase() === 'dark') !== dark)) continue;
        const source = bookmarkIcon(attrs.href?.trim(), base, httpUrl);
        if (source) (scheme ? themed : sources).push(source);
      }
      sources.unshift(...themed);
    } catch {
      // 网页读取失败时仍尝试站点默认图标。
    }
    const favicon = await loadIcons({}, new URL(target).origin, sources.slice(0, 8), dark);
    if (favicon) return { favicon, iconUrl: target };
  }

  return { loadIcons, loadPageIcon, loadAlternate: sources => Promise.any((Array.isArray(sources) ? sources.slice(0, 2) : [])
    .map(source => bookmarkIcon(source, undefined, httpUrl)).filter(Boolean).slice(0, 2).map(load)).catch(() => undefined) };
}

function trackIconRedirects(page, onNavigate) {
  let sources = [];
  page.on('did-start-navigation', (_event, target, sameDocument, mainFrame) => {
    if (mainFrame && !sameDocument) sources = [target];
  });
  page.on('did-redirect-navigation', (_event, target, _sameDocument, mainFrame) => {
    if (mainFrame) sources.push(target);
  });
  page.on('did-navigate', (_event, target) => onNavigate(sources, target));
}

module.exports = { createIconLoader, trackIconRedirects };
