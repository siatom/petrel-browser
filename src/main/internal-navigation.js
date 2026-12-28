function registerInternalProtocol(profile, resolvePage) {
  profile.protocol.handle('petrel', request => new Response('<!doctype html><meta charset="utf-8">', {
    status: resolvePage(request.url) ? 200 : 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" },
  }));
}

async function loadInternalPage(page, url) {
  if (!page.getURL()) await page.loadURL('about:blank');
  if (!page.isDestroyed()) await page.loadURL(url);
}

function updateTabLocation(tab, target, resolvePage) {
  tab.panel = resolvePage(target);
  tab.home = target === 'about:blank';
  tab.error = '';
}

module.exports = { registerInternalProtocol, loadInternalPage, updateTabLocation };
