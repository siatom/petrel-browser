const { randomUUID } = require('node:crypto');
const { t } = require('./i18n');

function ancestors(folders, parentId) {
  const chain = [];
  const seen = new Set();
  while (parentId) {
    const folder = folders.get(parentId);
    if (!folder || seen.has(parentId)) return null;
    seen.add(parentId);
    chain.push(folder);
    parentId = folder.parentId;
  }
  return chain;
}

function updateBookmarks(items, action, payload, httpUrl) {
  const { key, title, url, parentId, keys } = payload ?? {};
  const name = typeof title === 'string' ? title.trim().slice(0, 256) : '';
  const itemKey = item => item.id ?? item.url;
  const target = parentId || undefined;
  const find = value => items.find(item => itemKey(item) === value);
  const folders = new Map(items.filter(item => item.id).map(item => [item.id, item]));

  if (action === 'bookmark-folder-add') {
    if (!name || (target && !folders.has(target))) throw new Error(t('bookmarks.error.invalidFolder'));
    return [{ id: randomUUID(), title: name, parentId: target }, ...items];
  }
  if (action === 'bookmark-rename') {
    const current = find(key);
    if (!current || !name) throw new Error(t('bookmarks.error.nameRequired'));
    return items.map(item => item === current ? { ...item, title: name } : item);
  }
  if (action === 'bookmark-edit') {
    const current = find(key);
    if (!current || !name) throw new Error(t('bookmarks.error.titleRequired'));
    if (current.id) return items.map(item => item === current ? { ...item, title: name } : item);
    const href = typeof url === 'string' && httpUrl(url.trim());
    if (!href) throw new Error(t('bookmarks.error.invalidUrl'));
    if (items.some(item => item !== current && item.url === href)) throw new Error(t('bookmarks.error.duplicateUrl'));
    const edited = { ...current, title: name, url: href };
    if (new URL(current.url).origin !== new URL(href).origin) delete edited.favicon;
    if (current.url !== href) {
      if (current.iconUrl) delete edited.favicon;
      delete edited.iconUrl;
    }
    return items.map(item => item === current ? edited : item);
  }
  if (action === 'bookmark-reorder') {
    const source = find(key);
    const destination = find(payload?.targetKey);
    const position = payload?.position;
    if (!source || !destination || source === destination) return items;
    if (!['before', 'after', 'inside'].includes(position) || (position === 'inside' && !destination.id)) {
      throw new Error(t('bookmarks.error.invalidPosition'));
    }
    const parent = position === 'inside' ? destination.id : destination.parentId;
    const chain = ancestors(folders, parent);
    if (!chain || chain.some(folder => folder.id === source.id)) throw new Error(t('bookmarks.error.folderCycle'));
    const next = items.filter(item => item !== source);
    const moved = { ...source, parentId: parent };
    if (position === 'inside') next.push(moved);
    else next.splice(next.indexOf(destination) + (position === 'after' ? 1 : 0), 0, moved);
    return next;
  }
  const selected = new Set(Array.isArray(keys) ? keys : []);
  if (!items.some(item => selected.has(itemKey(item)))) return items;
  if (action === 'bookmark-move') {
    const chain = ancestors(folders, target);
    if (!chain || chain.some(folder => selected.has(folder.id))) throw new Error(t('bookmarks.error.invalidMoveTarget'));
    return items.map(item => selected.has(itemKey(item)) &&
      !ancestors(folders, item.parentId)?.some(folder => selected.has(folder.id)) ? { ...item, parentId: target } : item);
  }
  if (action === 'bookmark-delete-many') {
    return items.filter(item => !selected.has(itemKey(item)) &&
      !ancestors(folders, item.parentId)?.some(folder => selected.has(folder.id)));
  }
  return items;
}

function folderPathSegments(folders, parentId) {
  const segments = [];
  const seen = new Set();
  let current = parentId ? folders.get(parentId) : null;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    segments.unshift(current.title);
    current = current.parentId ? folders.get(current.parentId) : null;
  }
  return segments;
}

function bookmarkFolderList(items) {
  const folders = new Map(items.filter(item => item.id).map(item => [item.id, item]));
  return [...folders.values()]
    .map(folder => ({
      id: folder.id,
      title: folder.title,
      path: folderPathSegments(folders, folder.id).join('/'),
      ...(folder.parentId ? { parentId: folder.parentId } : {}),
    }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
}

function bookmarkFolderPath(items, folderId) {
  if (!folderId) return '';
  const folders = new Map(items.filter(item => item.id).map(item => [item.id, item]));
  return folderPathSegments(folders, folderId).join('/');
}

function resolveBookmarkFolder(items, ref) {
  const value = typeof ref === 'string' ? ref.trim() : '';
  if (!value) return { root: true };
  const folders = new Map(items.filter(item => item.id).map(item => [item.id, item]));
  const byId = folders.get(value);
  if (byId) return { folder: byId, path: folderPathSegments(folders, byId.id).join('/') };
  const entries = bookmarkFolderList(items);
  const pathQuery = value.split('/').map(part => part.trim()).filter(Boolean).join('/').toLowerCase();
  let matches = pathQuery ? entries.filter(entry => entry.path.toLowerCase() === pathQuery) : [];
  if (!matches.length) {
    const lower = value.toLowerCase();
    matches = entries.filter(entry => entry.title.toLowerCase() === lower);
  }
  if (matches.length === 1) {
    return { folder: folders.get(matches[0].id), path: matches[0].path };
  }
  if (matches.length > 1) {
    return { error: `存在多个同名文件夹，请使用文件夹 id 或完整路径：${matches.map(entry => entry.path).join('、')}` };
  }
  const available = entries.map(entry => entry.path).slice(0, 30);
  return { error: `未找到文件夹「${value}」。可用文件夹：${available.length ? available.join('、') : '（无）'}` };
}

function mergeBookmarks(items, incoming) {
  const next = [...items];
  const remap = new Map();
  const urls = new Set(items.flatMap(item => item.url ? [item.url] : []));
  const folderKey = (parentId, title) => JSON.stringify([parentId, title]);
  const folders = new Map();
  for (const item of items) {
    if (item.id) folders.set(folderKey(item.parentId, item.title), item.id);
  }
  for (const item of incoming) {
    const parentId = remap.get(item.parentId);
    if (item.id) {
      const key = folderKey(parentId, item.title);
      const match = folders.get(key);
      remap.set(item.id, match ?? item.id);
      if (!match) {
        folders.set(key, item.id);
        next.push({ ...item, parentId });
      }
    } else if (!urls.has(item.url)) {
      urls.add(item.url);
      next.push({ ...item, parentId });
    }
  }
  return next;
}

function associateBookmarkIcons(items, sources, target) {
  const destination = URL.parse(target);
  if (!destination || !['http:', 'https:'].includes(destination.protocol)) return items;
  const visited = new Set(sources.map(source => URL.parse(source)?.href).filter(Boolean));
  let changed = false;
  const next = items.map(item => {
    if (!item.url || (!visited.has(item.url) && !visited.has(item.iconUrl))) return item;
    const iconUrl = destination.href === item.url ? undefined : destination.href;
    if (iconUrl === item.iconUrl) return item;
    changed = true;
    const updated = { ...item };
    if (iconUrl) updated.iconUrl = iconUrl;
    else delete updated.iconUrl;
    return updated;
  });
  return changed ? next : items;
}

function bookmarkIconOrigins(value, redirectedUrl) {
  const redirect = URL.parse(redirectedUrl);
  const url = redirect && ['http:', 'https:'].includes(redirect.protocol) ? redirect : URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return [];
  const origin = url.origin;
  if (url.protocol !== 'http:' || url.port) return [origin];
  url.protocol = 'https:';
  return [url.origin, origin];
}

function syncBookmarkIcons(items, history, dark) {
  const originList = [];
  const seen = new Set();
  for (const item of items) {
    if (!item.url) continue;
    for (const origin of bookmarkIconOrigins(item.url, item.iconUrl)) {
      if (seen.has(origin)) continue;
      seen.add(origin);
      originList.push(origin);
    }
  }
  let cached;
  if (typeof history?.icons === 'function') {
    cached = history.icons(originList, dark);
  } else {
    cached = new Map();
    for (const origin of originList) cached.set(origin, history?.icon?.(origin, dark));
  }
  const saved = new Map();
  for (const item of items) {
    if (!item.url || !item.favicon) continue;
    const origin = bookmarkIconOrigins(item.url, item.iconUrl)[0];
    if (!saved.has(origin)) saved.set(origin, item.favicon);
  }
  let changed = false;
  const next = items.map(item => {
    if (!item.url) return item;
    const origins = bookmarkIconOrigins(item.url, item.iconUrl);
    const favicon = origins.map(origin => cached.get(origin)).find(Boolean) ?? item.favicon ?? saved.get(origins[0]);
    if (!favicon || favicon === item.favicon) return item;
    changed = true;
    return { ...item, favicon };
  });
  return changed ? next : items;
}

module.exports = {
  ancestors, updateBookmarks, mergeBookmarks, syncBookmarkIcons, bookmarkIconOrigins, associateBookmarkIcons,
  bookmarkFolderList, bookmarkFolderPath, resolveBookmarkFolder,
};
