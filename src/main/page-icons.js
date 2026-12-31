const { bookmarkIcon } = require('./bookmark-html');
const { net } = require('electron');
const { t } = require('./i18n');

async function readIconPage(profile, url, httpUrl) {
  const request = net.request({ url, session: profile, redirect: 'manual', useSessionCookies: true });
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
  const image = await profile.fetch(source, { signal: AbortSignal.timeout(4000) });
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

  function remember(key, icon) {
    resolved.delete(key);
    resolved.set(key, icon);
    if (resolved.size > 256) resolved.delete(resolved.keys().next().value);
  }

  function load(source) {
    if (source.startsWith('data:')) return Promise.resolve(source);
    if (!pending.has(source)) {
      pending.set(source, downloadIcon(profile, source).finally(() => pending.delete(source)));
    }
    return pending.get(source);
  }

  async function loadIcons(tab, origin, sources, dark = false) {
    const fallback = origin + '/favicon.ico';
    const icons = [...new Set(sources.map(source => bookmarkIcon(source, undefined, httpUrl)).filter(Boolean))];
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
    for (let index = 0; index < icons.length; index += 2) {
      const batch = icons.slice(index, index + 2);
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
      const page = await readIconPage(profile, url, httpUrl);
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

  return { loadIcons, loadPageIcon, loadAlternate: sources => Promise.any(sources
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
