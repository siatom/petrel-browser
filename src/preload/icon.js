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

  let scheduled = false;
  function scheduleUpdate() {
    if (scheduled) return;
    scheduled = true;
    const run = () => {
      scheduled = false;
      updateIcons();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 50);
  }

  function iconLink(node) {
    return node.nodeType === 1 && (node.matches?.('link[rel~="icon" i]') || node.querySelector?.('link[rel~="icon" i]'));
  }

  window.addEventListener('DOMContentLoaded', () => {
    updateIcons();
    scheme.addEventListener('change', updateIcons);
    if (!document.head) return;
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.target.tagName === 'LINK') { scheduleUpdate(); return; }
          continue;
        }
        for (const node of record.addedNodes) if (iconLink(node)) { scheduleUpdate(); return; }
        for (const node of record.removedNodes) if (iconLink(node)) { scheduleUpdate(); return; }
      }
    }).observe(document.head, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['href', 'rel', 'media'],
    });
  }, { once: true });
}
