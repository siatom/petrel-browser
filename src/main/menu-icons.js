const path = require('node:path');
const { nativeImage, nativeTheme } = require('electron');

const names = 'key-round bookmark download history panel-top pin house external-link link image play pause volume-x volume-2 repeat undo-2 redo-2 scissors copy clipboard text-cursor-input search arrow-left arrow-right rotate-cw folder'.split(' ');
const cache = new Map();
let atlas;
const iconSize = 32;

function menuItem(icon, options) {
  const dark = nativeTheme.shouldUseDarkColors;
  const key = icon + ':' + dark;
  if (!cache.has(key)) {
    atlas ??= nativeImage.createFromPath(path.join(__dirname, '../../assets/menu/icons.png'));
    const tile = atlas.crop({ x: names.indexOf(icon) * iconSize, y: dark ? iconSize : 0, width: iconSize, height: iconSize });
    const image = tile.resize({ width: 16, height: 16 });
    image.addRepresentation({ buffer: tile.toPNG(), scaleFactor: 2 });
    if (process.platform === 'darwin') image.setTemplateImage(true);
    cache.set(key, image);
  }
  return { ...options, icon: cache.get(key), registerAccelerator: false };
}

module.exports = { menuItem };
