const { net } = require('electron');
const { t } = require('./i18n');

async function checkLink({ url, profile, httpUrl, timeoutMs }) {
  if (!httpUrl(url)) return { url, status: 'unknown', reason: t('bookmarkLink.reason.invalidUrl') };
  const request = net.request({ url, session: profile, redirect: 'manual', useSessionCookies: true });
  let timer;
  let redirects = 0;
  try {
    return await new Promise(resolve => {
      function finish(result) {
        resolve({ url, ...result });
        request.abort();
      }
      timer = setTimeout(() => finish({ status: 'unknown', reason: t('bookmarkLink.reason.timeout') }), timeoutMs);
      request.on('redirect', (_code, _method, destination) => {
        if (!httpUrl(destination) || ++redirects > 10) {
          finish({ status: 'unknown', reason: t('bookmarkLink.reason.redirect') });
          return;
        }
        request.followRedirect();
      });
      request.once('error', () => finish({ status: 'unknown', reason: t('bookmarkLink.reason.network') }));
      request.once('response', response => {
        const code = response.statusCode;
        const status = [404, 410].includes(code) ? 'invalid' : code >= 200 && code < 300 ? 'valid' : 'unknown';
        finish({ status, code, reason: 'HTTP ' + code });
      });
      request.end();
    });
  } finally {
    clearTimeout(timer);
  }
}

async function checkBookmarkLinks({ items, profile, httpUrl, timeoutMs, concurrency, onProgress }) {
  const urls = [...new Set(items.filter(item => item.url).map(item => item.url))];
  const results = [];
  let cursor = 0;
  onProgress(results, urls.length);
  async function worker() {
    while (cursor < urls.length) {
      const url = urls[cursor++];
      const result = await checkLink({ url, profile, httpUrl, timeoutMs });
      results.push(result);
      onProgress([...results], urls.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return results;
}

function invalidBookmarkKeys(items, results) {
  const invalid = new Set(results.filter(result => result.status === 'invalid').map(result => result.url));
  return items.filter(item => item.url && invalid.has(item.url)).map(item => item.url);
}

module.exports = { checkBookmarkLinks, invalidBookmarkKeys };
