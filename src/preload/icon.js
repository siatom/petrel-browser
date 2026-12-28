const { ipcRenderer } = require('electron');

if (process.isMainFrame) {
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  let previous;
  function updateIcons() {
    const themed = [];
    const generic = [];
    const alternate = [];
    for (const link of document.querySelectorAll('link[rel~="icon" i][href]')) {
      if (!link.getAttribute('href').trim()) continue;
      const media = link.media.trim();
      const color = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i.test(media);
      if (media && !matchMedia(media).matches) {
        if (color) alternate.push(link.href);
        continue;
      }
      if (/prefers-color-scheme/i.test(media)) themed.push(link.href);
      else generic.push(link.href);
    }
    const sources = themed.length ? themed : generic;
    if (themed.length && !alternate.length) alternate.push(...generic);
    const key = JSON.stringify([sources, scheme.matches, alternate]);
    if (previous === key) return;
    previous = key;
    ipcRenderer.send('page:icons', sources, scheme.matches, alternate);
  }

  window.addEventListener('DOMContentLoaded', () => {
    updateIcons();
    scheme.addEventListener('change', updateIcons);
    if (!document.head) return;
    new MutationObserver(updateIcons).observe(document.head, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['href', 'rel', 'media'],
    });
  }, { once: true });
}
