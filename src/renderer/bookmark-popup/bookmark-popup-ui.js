const { act, onItems } = window.bookmarkPopup;
const panels = [];
const dragType = 'application/x-petrel-bookmark';
const labels = { title: 'Bookmarks', menu: 'Bookmark', emptyFolder: 'Empty folder', name: 'Bookmark name' };
const UI_FONT_FALLBACK = '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", system-ui, sans-serif';
function applyUiAppearance(ui) {
  const root = document.documentElement;
  const name = typeof ui?.font === 'string'
    ? ui.font.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim().slice(0, 120)
    : '';
  if (name) root.style.setProperty('--ui-font-family', '"' + name + '", ' + UI_FONT_FALLBACK);
  else root.style.removeProperty('--ui-font-family');
  root.style.setProperty('--ui-font-scale', ui?.size === 'small' ? '0.9' : ui?.size === 'large' ? '1.15' : '1');
}
const menuItems = new Map();
let cancelRename;
let draggingKey = '';
let externalDragKey = '';
let currentFolderId = '';
let dragOpenTimer;
let dragOpenKey = '';
function isBookmarkDrag(event) {
  return Boolean(draggingKey || externalDragKey) || Boolean(event.dataTransfer?.types.includes(dragType));
}
function dragKeyOf(event) {
  return event.dataTransfer?.getData(dragType) || draggingKey || externalDragKey;
}
function cancelDragOpen() {
  if (dragOpenTimer) clearTimeout(dragOpenTimer);
  dragOpenTimer = undefined;
  dragOpenKey = '';
}
function scheduleDragOpen(key, open) {
  if (dragOpenKey === key) return;
  cancelDragOpen();
  dragOpenKey = key;
  dragOpenTimer = setTimeout(() => {
    dragOpenTimer = undefined;
    dragOpenKey = '';
    open();
  }, 400);
}

function trimPanels(depth) {
  cancelDragOpen();
  for (const panel of panels.splice(depth)) {
    panel.anchor?.setAttribute('aria-expanded', 'false');
    panel.element.remove();
  }
}

function showMenu(items, x, y, depth, anchor, folderKey = '') {
  trimPanels(depth);
  const menu = document.createElement('div');
  menu.className = 'bookmark-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', anchor?.textContent || labels.menu);
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'bookmark-menu-empty';
    empty.textContent = labels.emptyFolder;
    menu.append(empty);
  }
  for (const item of items) {
    menuItems.set(item.key, item);
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.title = item.url ? item.title + '\n' + item.url : item.title;
    button.dataset.key = item.key;
    button.draggable = true;
    const label = document.createElement('span');
    label.className = 'menu-label';
    label.textContent = item.title;
    const icon = document.createElement('img');
    icon.alt = '';
    icon.draggable = false;
    if (item.children) icon.src = '../../../assets/icons/default-folder.svg';
    else {
      const fallback = '../../../assets/icons/default-bookmark.svg';
      if (item.favicon) icon.addEventListener('error', () => { icon.src = fallback; }, { once: true });
      icon.src = item.favicon || fallback;
    }
    button.append(icon, label);
    const openFolder = () => {
      if (!item.children || button.getAttribute('aria-expanded') === 'true') return;
      const rect = button.getBoundingClientRect();
      showMenu(item.children, rect.right + 7, rect.top - 5, depth + 1, button, item.key);
      button.setAttribute('aria-expanded', 'true');
    };
    if (item.children) {
      button.setAttribute('aria-haspopup', 'menu');
      button.setAttribute('aria-expanded', 'false');
      const arrow = document.createElement('span');
      arrow.className = 'submenu-arrow';
      arrow.textContent = '›';
      arrow.setAttribute('aria-hidden', 'true');
      button.append(arrow);
    }
    button.addEventListener('mouseenter', () => {
      if (item.children) openFolder();
      else trimPanels(depth + 1);
    });
    button.addEventListener('click', event => {
      if (item.children) openFolder();
      else act('open', { key: item.key, newTab: event.ctrlKey || event.metaKey });
    });
    button.addEventListener('auxclick', event => {
      if (event.button === 1 && item.url) { event.preventDefault(); act('open', { key: item.key, newTab: true }); }
    });
    button.addEventListener('contextmenu', event => {
      event.preventDefault();
      act('context', { key: item.key, x: event.clientX, y: event.clientY });
    });
    button.addEventListener('dragstart', event => {
      draggingKey = item.key;
      document.body.classList.add('is-bookmark-dragging');
      event.dataTransfer.setData(dragType, item.key);
      event.dataTransfer.effectAllowed = 'move';
      trimPanels(depth + 1);
    });
    button.addEventListener('dragend', () => {
      draggingKey = '';
      cancelDragOpen();
      document.body.classList.remove('is-bookmark-dragging');
      for (const target of document.querySelectorAll('[data-drop]')) delete target.dataset.drop;
    });
    button.addEventListener('dragover', event => {
      if (!isBookmarkDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const rect = button.getBoundingClientRect();
      const ratio = (event.clientY - rect.top) / rect.height;
      const position = item.children && ratio > 0.25 && ratio < 0.75 ? 'inside' : ratio < 0.5 ? 'before' : 'after';
      button.dataset.drop = position;
      if (item.children && position === 'inside' && button.getAttribute('aria-expanded') !== 'true') scheduleDragOpen(item.key, openFolder);
      else if (dragOpenKey === item.key) cancelDragOpen();
    });
    button.addEventListener('dragleave', event => {
      if (button.contains(event.relatedTarget)) return;
      delete button.dataset.drop;
      if (dragOpenKey === item.key) cancelDragOpen();
    });
    button.addEventListener('drop', event => {
      event.preventDefault();
      cancelDragOpen();
      const key = dragKeyOf(event);
      if (key && button.dataset.drop) act('drop', { key, targetKey: item.key, position: button.dataset.drop });
      delete button.dataset.drop;
    });
    button.addEventListener('keydown', event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return;
      event.preventDefault();
      const buttons = Array.from(menu.querySelectorAll('button'));
      const index = buttons.indexOf(button);
      if (event.key === 'ArrowDown') buttons[(index + 1) % buttons.length].focus();
      if (event.key === 'ArrowUp') buttons[(index + buttons.length - 1) % buttons.length].focus();
      if (event.key === 'Home') buttons[0].focus();
      if (event.key === 'End') buttons.at(-1).focus();
      if (event.key === 'ArrowRight' && item.children) { openFolder(); panels[depth + 1]?.element.querySelector('button')?.focus(); }
      if (event.key === 'ArrowLeft' && anchor) { trimPanels(depth); anchor.focus(); }
    });
    menu.append(button);
  }
  const top = anchor ? panels[0].element.getBoundingClientRect().top : Math.max(8, Math.min(y, innerHeight - 52));
  menu.style.maxHeight = innerHeight - top - 8 + 'px';
  menu.addEventListener('dragover', event => {
    if (!isBookmarkDrag(event)) return;
    if (event.target?.closest?.('button')) { delete menu.dataset.drop; return; }
    if (!folderKey) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    menu.dataset.drop = 'inside';
  });
  menu.addEventListener('dragleave', event => {
    if (menu.contains(event.relatedTarget)) return;
    delete menu.dataset.drop;
  });
  menu.addEventListener('drop', event => {
    if (!isBookmarkDrag(event) || event.target?.closest?.('button')) return;
    delete menu.dataset.drop;
    if (!folderKey) return;
    event.preventDefault();
    const key = dragKeyOf(event);
    if (!key || key === folderKey) return;
    cancelDragOpen();
    act('drop', { key, targetKey: folderKey, position: 'inside' });
  });
  document.body.append(menu);
  panels.push({ element: menu, anchor });
  const rect = menu.getBoundingClientRect();
  const left = anchor && x + rect.width > innerWidth - 8 ? anchor.getBoundingClientRect().left - rect.width - 7 : x;
  menu.style.left = Math.max(8, Math.min(left, innerWidth - rect.width - 8)) + 'px';
  menu.style.top = Math.max(top, Math.min(y, innerHeight - rect.height - 8)) + 'px';
  menu.addEventListener('scroll', () => trimPanels(depth + 1));
}

document.addEventListener('click', event => { if (event.target === document.body || event.target === document.documentElement) act('close'); });
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || cancelRename) return;
  if (event.key === 'Escape') { event.preventDefault(); act('close'); return; }
  if (event.target !== document.body || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const buttons = panels[0]?.element.querySelectorAll('button');
  if (buttons?.length) buttons[['ArrowUp', 'End'].includes(event.key) ? buttons.length - 1 : 0].focus();
});
document.addEventListener('dragend', () => {
  draggingKey = '';
  cancelDragOpen();
  document.body.classList.remove('is-bookmark-dragging');
  hideBarIndicator();
  for (const item of document.querySelectorAll('[data-drop]')) delete item.dataset.drop;
});
window.bookmarkPopup.onRename(key => {
  cancelRename?.();
  const item = menuItems.get(key);
  const target = Array.from(document.querySelectorAll('.bookmark-menu button')).find(button => button.dataset.key === key);
  if (!item || !target) return;
  const finish = () => { cancelRename = null; target.focus(); };
  cancelRename = window.editBookmarkName(target, item.title,
    title => { finish(); act('rename', { key, title }); }, finish);
});
window.bookmarkPopup.onRenamed(({ key, title }) => {
  const item = menuItems.get(key);
  if (item) item.title = title;
  const target = Array.from(document.querySelectorAll('.bookmark-menu button')).find(button => button.dataset.key === key);
  if (!target) return;
  target.querySelector('.menu-label').textContent = title;
  target.title = item?.url ? title + '\n' + item.url : title;
});
window.bookmarkPopup.onRemoved(key => {
  const item = menuItems.get(key);
  if (item) {
    const forget = entry => { menuItems.delete(entry.key); entry.children?.forEach(forget); };
    forget(item);
  }
  const target = Array.from(document.querySelectorAll('.bookmark-menu button')).find(button => button.dataset.key === key);
  if (!target) return;
  const menu = target.closest('.bookmark-menu');
  const depth = panels.findIndex(panel => panel.element === menu);
  if (depth >= 0) trimPanels(depth + 1);
  target.remove();
  if (!menu.querySelector('button')) {
    const empty = document.createElement('p');
    empty.className = 'bookmark-menu-empty';
    empty.textContent = labels.emptyFolder;
    menu.append(empty);
  }
});
let activeFolder;
let barDrop;
let barIndicator;
let barRect;
let barItems = [];
function barDropPosition(clientX) {
  for (const item of barItems) {
    if (clientX < (item.left + item.right) / 2) return { targetKey: item.key, position: 'before', x: item.left };
  }
  const last = barItems.at(-1);
  return last ? { targetKey: last.key, position: 'after', x: last.right } : { position: 'root', x: null };
}
function showBarIndicator(x) {
  if (!barIndicator || !barRect) return;
  if (x === null) {
    barIndicator.style.display = 'none';
    return;
  }
  barIndicator.style.display = 'block';
  barIndicator.style.left = Math.max(barRect.left, Math.min(x, barRect.right)) + 'px';
}
function hideBarIndicator() {
  if (barIndicator) barIndicator.style.display = 'none';
}
onItems(({ items, x, y, folders, bar, barItems: nextBarItems, dragKey, folderId, labels: nextLabels, ui }) => {
  if (nextLabels) {
    Object.assign(labels, nextLabels);
    document.title = labels.title;
    if (nextLabels.language) document.documentElement.lang = nextLabels.language === 'zh-CN' ? 'zh-CN' : 'en';
  }
  if (ui) applyUiAppearance(ui);
  if (Array.isArray(nextBarItems)) barItems = nextBarItems;
  if (typeof folderId === 'string') currentFolderId = folderId;
  if (typeof dragKey === 'string' && dragKey) {
    externalDragKey = dragKey;
    document.body.classList.add('is-bookmark-dragging');
  }
  if (bar && !barDrop) {
    barRect = bar;
    const overlay = document.createElement('div');
    overlay.className = 'bar-drop';
    Object.assign(overlay.style, {
      left: bar.left + 'px', top: bar.top + 'px',
      width: bar.right - bar.left + 'px', height: bar.bottom - bar.top + 'px',
    });
    overlay.addEventListener('dragover', event => {
      if (!isBookmarkDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      showBarIndicator(barDropPosition(event.clientX).x);
    });
    overlay.addEventListener('dragleave', event => {
      if (overlay.contains(event.relatedTarget)) return;
      hideBarIndicator();
    });
    overlay.addEventListener('drop', event => {
      event.preventDefault();
      event.stopPropagation();
      const key = dragKeyOf(event);
      hideBarIndicator();
      if (!key) return;
      const { x: indicatorX, ...position } = barDropPosition(event.clientX);
      act('drop', { key, ...position });
    });
    overlay.addEventListener('click', () => {
      if (!draggingKey) act('close');
    });
    barIndicator = document.createElement('div');
    barIndicator.className = 'bar-drop-indicator';
    Object.assign(barIndicator.style, {
      left: bar.left + 'px', top: bar.top + 3 + 'px',
      height: Math.max(0, bar.bottom - bar.top - 6) + 'px',
    });
    barDrop = overlay;
    document.body.append(overlay, barIndicator);
  }
  if (folders) {
    activeFolder = folders.find(folder => folder.left === x)?.id;
    for (const folder of folders) {
      const target = document.createElement('div');
      target.className = 'folder-target';
      Object.assign(target.style, {
        left: folder.left + 'px', top: folder.top + 'px',
        width: folder.right - folder.left + 'px', height: folder.bottom - folder.top + 'px',
      });
      target.addEventListener('mouseenter', () => {
        if (cancelRename || draggingKey || externalDragKey || activeFolder === folder.id) return;
        activeFolder = folder.id;
        act('switch', folder.id);
      });
      target.addEventListener('click', () => {
        if (!draggingKey && !externalDragKey) act('close');
      });
      target.addEventListener('dragover', event => {
        if (!isBookmarkDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        hideBarIndicator();
      });
      target.addEventListener('drop', event => {
        event.preventDefault();
        event.stopPropagation();
        const key = dragKeyOf(event);
        hideBarIndicator();
        if (key && key !== folder.id) act('drop', { key, targetKey: folder.id, position: 'inside' });
      });
      document.body.append(target);
    }
  }
  menuItems.clear();
  showMenu(items, x, y, 0, null, currentFolderId);
});
