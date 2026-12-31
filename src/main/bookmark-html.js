const { randomUUID } = require('node:crypto');
const { t } = require('./i18n');

function exportBookmarks(bookmarks) {
  const escape = value => value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
  const groups = new Map();
  for (const item of bookmarks) {
    if (!groups.has(item.parentId)) groups.set(item.parentId, []);
    groups.get(item.parentId).push(item);
  }
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    `<TITLE>${t('bookmark.html.title')}</TITLE>`,
    `<H1>${t('bookmark.html.title')}</H1>`,
  ];
  function section(parentId, depth) {
    const indent = '    '.repeat(depth);
    lines.push(indent + '<DL><p>');
    for (const { id, url, title } of groups.get(parentId) ?? []) {
      if (id) {
        lines.push(indent + '    <DT><H3>' + escape(title) + '</H3>');
        section(id, depth + 1);
      } else {
        lines.push(indent + '    <DT><A HREF="' + escape(url) + '">' + escape(title) + '</A>');
      }
    }
    lines.push(indent + '</DL><p>');
  }
  section(undefined, 0);
  lines.push('');
  return lines.join('\n');
}

function label(node) {
  const nodes = [node];
  const text = [];
  while (nodes.length) {
    const current = nodes.pop();
    if (current.nodeName === '#text') text.push(current.value);
    else {
      const children = current.childNodes ?? [];
      for (let index = children.length - 1; index >= 0; index--) nodes.push(children[index]);
    }
  }
  return text.join('').trim().slice(0, 256);
}

function bookmarkIcon(value, base, httpUrl) {
  if (typeof value !== 'string' || !value) return;
  if (/^data:image\/[\w.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(value)) {
    const data = value.slice(value.indexOf(',') + 1);
    if (data.length % 4 === 0 && Buffer.byteLength(data, 'base64') <= 512 * 1024) return value;
    return;
  }
  if (URL.canParse(value, base)) return httpUrl(new URL(value, base).href);
}

async function importBookmarks(html, httpUrl) {
  const { parse } = await import('parse5');
  const bookmarks = [];
  const urls = new Set();
  function visit(node, parentId) {
    if (node.tagName === 'a') {
      const url = httpUrl(node.attrs.find(attribute => attribute.name === 'href')?.value);
      if (url && !urls.has(url)) {
        urls.add(url);
        const icon = node.attrs.find(attribute => attribute.name === 'icon')?.value;
        const favicon = bookmarkIcon(icon, url, httpUrl);
        bookmarks.push({ url, title: label(node) || url, ...(favicon && { favicon }), ...(parentId && { parentId }) });
      }
      return;
    }
    let pendingFolder;
    for (const child of node.childNodes ?? []) {
      if (child.tagName === 'h3' && node.tagName === 'dt') continue;
      const heading = child.tagName === 'dt' && child.childNodes.find(candidate => candidate.tagName === 'h3');
      if (heading) {
        const toolbar = !parentId && heading.attrs.some(attribute =>
          attribute.name === 'personal_toolbar_folder' && attribute.value.toLowerCase() === 'true');
        const id = toolbar ? undefined : randomUUID();
        if (!toolbar) bookmarks.push({ id, title: label(heading) || t('bookmark.html.untitledFolder'), ...(parentId && { parentId }) });
        visit(child, id);
        pendingFolder = child.childNodes.some(candidate => candidate.tagName === 'dl') ? undefined : { parentId: id };
      } else if (child.tagName === 'dl' && pendingFolder) {
        visit(child, pendingFolder.parentId);
        pendingFolder = undefined;
      } else {
        if (child.tagName && child.tagName !== 'p') pendingFolder = undefined;
        visit(child, parentId);
      }
    }
  }
  visit(parse(html), undefined);
  return bookmarks;
}

module.exports = { exportBookmarks, importBookmarks, bookmarkIcon };
