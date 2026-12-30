const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, Menu, ipcMain, nativeTheme, clipboard } = require('electron');
const { bookmarkItems, openBookmarkPopup } = require('../../src/main/bookmark-popup');
const { updateBookmarks } = require('../../src/main/bookmarks');

const { menuItem } = require('../../src/main/menu-icons');

async function run() {
  await app.whenReady();
  const icons = ['bookmark-plus', 'folder-plus', 'library', 'pencil', 'folder-input', 'trash-2', 'toggle-left', 'toggle-right', 'file-pen-line'];
  const images = new Set();
  const theme = nativeTheme.themeSource;
  for (const mode of ['light', 'dark']) {
    nativeTheme.themeSource = mode;
    const menu = Menu.buildFromTemplate(icons.map(name => menuItem(name, { label: name })));
    for (const item of menu.items) {
      assert.deepEqual(item.icon.getSize(), { width: 16, height: 16 });
      images.add(item.icon.toDataURL());
    }
  }
  nativeTheme.themeSource = theme;
  assert.equal(images.size, icons.length * 2);
  const owner = new BrowserWindow({ width: 800, height: 600, show: false });
  let bookmarks = [
    { id: 'folder', title: '目录' },
    { url: 'https://example.com/?a=1&b=2', title: '<书签 & 标题>', parentId: 'folder' },
    { id: 'nested', title: '子目录', parentId: 'folder' },
    { url: 'https://example.com/nested', title: '深层书签', parentId: 'nested', favicon: 'data:image/png;base64,AAAA' },
    { url: 'https://example.com/icon', title: '自带图标', parentId: 'nested', favicon: '../../../assets/icons/default-folder.svg' },
  ];
  const listeners = ipcMain.listenerCount('bookmark-popup:action');
  try {
    for (const [parentId, expectedTitle, expectedUrl] of [['folder', '<书签 & 标题>', 'https://example.com/?a=1&b=2'], ['nested', '深层书签', 'https://example.com/nested']]) {
      let contextMenu;
      let contextHost;
      let contextVisible = false;
      const popup = openBookmarkPopup({
        owner, items: bookmarkItems(bookmarks, parentId, 0), x: 760, y: 120,
        folders: [{ id: parentId, left: 760, right: 780, top: 94, bottom: 120 },
          { id: 'long', left: 110, right: 200, top: 94, bottom: 120 }],
        getFolderItems: key => bookmarkItems(bookmarks, key, 0),
        onOpen: url => owner.loadURL(url),
        onContext: (key, position, host, dismiss) => {
          let renameKey;
          contextHost = host;
          contextMenu = Menu.buildFromTemplate([
            { id: 'copy', label: '复制书签地址', click: () => clipboard.writeText(key) },
            { id: 'rename', label: '重命名', click: () => { renameKey = key; } },
          ]);
          contextMenu.on('menu-will-show', () => { contextVisible = true; });
          contextMenu.on('menu-will-close', () => { contextVisible = false; });
          contextMenu.popup({ window: host, x: position.x, y: position.y, callback: () => dismiss(renameKey) });
        },
        onDrop: value => { bookmarks = updateBookmarks(bookmarks, 'bookmark-reorder', value, value => new URL(value).href); },
        onRename: value => {
          bookmarks = updateBookmarks(bookmarks, 'bookmark-rename', value, value => new URL(value).href);
          return bookmarks.find(item => (item.id ?? item.url) === value.key).title;
        },
      });
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (popup.isFocused() && !popup.webContents.isLoading() &&
              await popup.webContents.executeJavaScript('Boolean(document.querySelector(".bookmark-menu"))')) break;
          await delay(30);
        }
        assert.equal(await popup.webContents.executeJavaScript('document.activeElement === document.body'), true);
        if (parentId === 'folder') {
          const icon = await popup.webContents.executeJavaScript(`(async () => {
            const image = document.querySelector('button[aria-haspopup="menu"] img');
            await image.decode();
            return [image.getAttribute('src'), image.width, image.height, image.draggable];
          })()`);
          assert.deepEqual(icon, ['../../../assets/icons/default-folder.svg', 16, 16, false]);
        }
        const sources = await popup.webContents.executeJavaScript(`Promise.all(
          Array.from(document.querySelectorAll('.bookmark-menu button:not([aria-haspopup]) img'), async image => {
            if (!image.complete || !image.naturalWidth) await new Promise(resolve => image.addEventListener('load', resolve, { once: true }));
            await image.decode();
            return image.getAttribute('src');
          })
        )`);
        assert.deepEqual(sources, parentId === 'folder' ? ['../../../assets/icons/default-bookmark.svg'] : ['../../../assets/icons/default-bookmark.svg', '../../../assets/icons/default-folder.svg']);
        const state = await popup.webContents.executeJavaScript(`(() => {
          const item = document.querySelector('.bookmark-menu button');
          const rect = document.querySelector('.bookmark-menu').getBoundingClientRect();
          return {title: item.title, label: item.querySelector('.menu-label').textContent, key: item.dataset.key,
            draggable: item.draggable, role: item.getAttribute('role'),
            bounds: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
            dark: matchMedia('(prefers-color-scheme: dark)').matches,
            node: typeof process, api: typeof window.bookmarkPopup.act};
        })()`);
        assert.equal(state.title, expectedTitle + '\n' + expectedUrl);
        assert.equal(state.label, expectedTitle);
        assert.equal(state.key, expectedUrl);
        assert.equal(state.draggable, true);
        assert.equal(state.role, 'menuitem');
        assert.equal(state.bounds, true);
        assert.equal(state.dark, nativeTheme.shouldUseDarkColors);
        assert.equal(state.node, 'undefined');
        assert.equal(state.api, 'function');
        assert.equal(ipcMain.listenerCount('bookmark-popup:action'), listeners + 1);
        await popup.webContents.executeJavaScript(`(() => {
          const item = document.querySelector('.bookmark-menu button');
          const rect = item.getBoundingClientRect();
          item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(rect.left + 20), clientY: Math.round(rect.top + 12) }));
        })()`);
        for (let attempt = 0; attempt < 100 && !contextVisible; attempt++) await delay(20);
        assert.equal(contextHost, popup);
        assert.equal(contextVisible, true);
        await delay(100);
        assert.equal(popup.isDestroyed(), false);
        assert.equal(contextVisible, true);
        const previousClipboard = await clipboard.readText();
        try {
          await contextMenu.getMenuItemById('copy').click({}, popup, popup.webContents);
          assert.equal(await clipboard.readText(), expectedUrl);
        } finally {
          await clipboard.writeText(previousClipboard);
        }
        contextMenu.getMenuItemById('rename').click({}, popup, popup.webContents);
        contextMenu.closePopup(popup);
        for (let attempt = 0; attempt < 100; attempt++) {
          if (popup.isDestroyed()) break;
          if (await popup.webContents.executeJavaScript('Boolean(document.querySelector(".bookmark-inline-editor input"))')) break;
          await delay(20);
        }
        assert.equal(popup.isDestroyed(), false);
        assert.equal(await popup.webContents.executeJavaScript('document.activeElement.getAttribute("aria-label")'), '书签名称');
        const renamedTitle = expectedTitle + ' 修改';
        await popup.webContents.executeJavaScript(`{
          const input = document.querySelector('.bookmark-inline-editor input');
          input.value = ${JSON.stringify('  ' + renamedTitle + '  ')};
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        }`);
        for (let attempt = 0; attempt < 100 && bookmarks.find(item => item.url === expectedUrl).title !== renamedTitle; attempt++) await delay(20);
        assert.equal(bookmarks.find(item => item.url === expectedUrl).title, renamedTitle);
        for (let attempt = 0; attempt < 100; attempt++) {
          if (await popup.webContents.executeJavaScript(`document.querySelector('.bookmark-menu button').title === ${JSON.stringify(renamedTitle + '\n' + expectedUrl)}`)) break;
          await delay(20);
        }
        assert.equal(await popup.webContents.executeJavaScript('document.querySelector(".bookmark-menu button").title'), renamedTitle + '\n' + expectedUrl);
        popup.webContents.send('bookmark-popup:rename', expectedUrl);
        await delay(30);
        await popup.webContents.executeJavaScript(`{
          const input = document.querySelector('.bookmark-inline-editor input');
          input.value = '取消修改';
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        }`);
        assert.equal(popup.isDestroyed(), false);
        assert.equal(bookmarks.find(item => item.url === expectedUrl).title, renamedTitle);
        assert.equal(await popup.webContents.executeJavaScript('Boolean(document.querySelector(".bookmark-inline-editor"))'), false);
        assert.equal(owner.webContents.getURL(), '');
        bookmarks.push(...Array.from({ length: 40 }, (_, index) => ({
          title: '书签' + index, url: 'https://example.com/' + index, parentId: 'long',
        })));
        popup.webContents.sendInputEvent({ type: 'mouseMove', x: 150, y: 105 });
        for (let attempt = 0; attempt < 50; attempt++) {
          if (await popup.webContents.executeJavaScript("document.querySelector('.menu-label').textContent === '书签0'")) break;
          await delay(20);
        }
        assert.deepEqual(await popup.webContents.executeJavaScript(`(() => {
          const menu = document.querySelector('.bookmark-menu');
          const rect = menu.getBoundingClientRect();
          return [rect.left, rect.top, rect.bottom <= innerHeight - 8, menu.scrollHeight > menu.clientHeight,
            document.activeElement === document.body];
        })()`), [110, 120, true, true, true]);
        popup.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' });
        await delay(40);
        assert.equal(await popup.webContents.executeJavaScript('document.activeElement.dataset.key'), 'https://example.com/0');
        popup.webContents.sendInputEvent({ type: 'mouseMove', x: 765, y: 105 });
        for (let attempt = 0; attempt < 50; attempt++) {
          if (await popup.webContents.executeJavaScript("document.querySelector('.menu-label').textContent") === renamedTitle) break;
          await delay(20);
        }
        assert.equal(await popup.webContents.executeJavaScript("document.querySelector('.menu-label').textContent"), renamedTitle);
        assert.equal(await popup.webContents.executeJavaScript('document.activeElement === document.body'), true);
        bookmarks = bookmarks.filter(item => item.parentId !== 'long');
        popup.close();
        for (let attempt = 0; attempt < 100 && !popup.isDestroyed(); attempt++) await delay(20);
        assert.equal(popup.isDestroyed(), true);
      } finally {
        if (!popup.isDestroyed()) popup.destroy();
      }
      assert.equal(ipcMain.listenerCount('bookmark-popup:action'), listeners);
    }
  } finally {
    owner.destroy();
  }
  console.log('通过书签菜单加载、右键菜单、原位重命名、Enter 保存、Esc 取消、网址提示及 IPC 清理集成验证');
}

run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
