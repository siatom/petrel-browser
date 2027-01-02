const path = require('node:path');
const { nativeImage, nativeTheme } = require('electron');

const names = 'key-round bookmark download history panel-top pin house external-link link image play pause volume-x volume-2 repeat undo-2 redo-2 scissors copy clipboard text-cursor-input search arrow-left arrow-right rotate-cw folder ghost maximize code expand code-xml x copy-x panel-left-close panel-right-close settings-2 sparkles languages send'.split(' ');
const cache = new Map();
const dataUrls = new Map();
const bookmarkIcons = 'bookmark-plus folder-plus library pencil folder-input trash-2 toggle-left toggle-right file-pen-line'.split(' ');
const atlases = new Map();
const iconSize = 32;
const positions = { ghost: 0, maximize: 1, code: 2 };

function iconTile(icon, dark) {
  const bookmark = bookmarkIcons.includes(icon);
  const file = bookmark ? 'bookmarks.png' : 'icons.png';
  const index = (bookmark ? bookmarkIcons : names).indexOf(icon);
  if (index < 0) return null;
  if (!atlases.has(file)) atlases.set(file, nativeImage.createFromPath(path.join(__dirname, '../../assets/menu', file)));
  return atlases.get(file).crop({ x: index * iconSize, y: dark ? iconSize : 0, width: iconSize, height: iconSize });
}

function menuItem(icon, options) {
  const dark = nativeTheme.shouldUseDarkColors;
  const key = icon + ':' + dark;
  if (!cache.has(key)) {
    const tile = iconTile(icon, dark);
    const image = tile.resize({ width: 16, height: 16 });
    image.addRepresentation({ buffer: tile.toPNG(), scaleFactor: 2 });
    if (process.platform === 'darwin') image.setTemplateImage(true);
    cache.set(key, image);
  }
  return { ...options, icon: cache.get(key), registerAccelerator: false };
}

function menuIconDataUrl(icon) {
  const dark = nativeTheme.shouldUseDarkColors;
  const key = icon + ':' + dark;
  if (!dataUrls.has(key)) dataUrls.set(key, iconTile(icon, dark).toDataURL());
  return dataUrls.get(key);
}

module.exports = { menuItem, menuIconDataUrl };
