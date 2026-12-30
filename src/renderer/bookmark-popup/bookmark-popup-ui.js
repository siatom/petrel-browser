const { act, onItems } = window.bookmarkPopup;
const panels = [];
const dragType = 'application/x-petrel-bookmark';
const menuItems = new Map();
let cancelRename;

function trimPanels(depth) {
  for (const panel of panels.splice(depth)) {
    panel.anchor?.setAttribute('aria-expanded', 'false');
    panel.element.remove();
  }
}

function showMenu(items, x, y, depth, anchor) {
  trimPanels(depth);
  const menu = document.createElement('div');
  menu.className = 'bookmark-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', anchor?.textContent || '书签');
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'bookmark-menu-empty';
    empty.textContent = '空文件夹';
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
      showMenu(item.children, rect.right + 7, rect.top - 5, depth + 1, button);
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
      event.dataTransfer.setData(dragType, item.key);
      event.dataTransfer.effectAllowed = 'move';
      trimPanels(depth + 1);
    });
    button.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes(dragType)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const rect = button.getBoundingClientRect();
      const ratio = (event.clientY - rect.top) / rect.height;
      button.dataset.drop = item.children && ratio > 0.25 && ratio < 0.75 ? 'inside' : ratio < 0.5 ? 'before' : 'after';
    });
    button.addEventListener('dragleave', event => { if (!button.contains(event.relatedTarget)) delete button.dataset.drop; });
    button.addEventListener('drop', event => {
      event.preventDefault();
      const key = event.dataTransfer.getData(dragType);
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
document.addEventListener('dragend', () => { for (const item of document.querySelectorAll('[data-drop]')) delete item.dataset.drop; });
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
    empty.textContent = '空文件夹';
    menu.append(empty);
  }
});
let activeFolder;
onItems(({ items, x, y, folders }) => {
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
        if (cancelRename || activeFolder === folder.id) return;
        activeFolder = folder.id;
        act('switch', folder.id);
      });
      target.addEventListener('click', () => act('close'));
      document.body.append(target);
    }
  }
  menuItems.clear();
  showMenu(items, x, y, 0, null);
});
