function registerInternalProtocol(profile, resolvePage) {
  profile.protocol.handle('petrel', request => new Response('<!doctype html><meta charset="utf-8">', {
    status: resolvePage(request.url) ? 200 : 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" },
  }));
}

function updateTabLocation(tab, target, resolvePage) {
  const page = resolvePage(target);
  if (target === 'about:blank') {
    tab.panel = null;
    tab.home = true;
  } else if (page) {
    tab.panel = page;
  } else {
    tab.home = false;
  }
  tab.error = '';
}

module.exports = { registerInternalProtocol, updateTabLocation };
