const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { updateBookmarks } = require('../../src/main/bookmarks');
const { bookmarkItems } = require('../../src/main/bookmark-popup');
const { importBookmarks, exportBookmarks } = require('../../src/main/bookmark-html');

const normalize = value => {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) ? url.href : null;
};

async function run() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'petrel-bookmarks-'));
  const file = path.join(directory, 'bookmarks.json');
  let bookmarks = [
    { title: '甲', url: 'https://example.com/a' },
    { title: '乙', url: 'https://example.com/b' },
    { id: 'folder', title: '文件夹' },
    { id: 'nested', title: '子文件夹', parentId: 'folder' },
    { title: '丙', url: 'https://example.com/c', parentId: 'folder' },
    { title: '丁', url: 'https://example.com/d', parentId: 'folder' },
    { title: '<标题 & 名称>', url: 'https://example.com/e?q=1&lang=zh', parentId: 'nested' },
  ];
  const reorder = async (key, targetKey, position) => {
    const next = updateBookmarks(bookmarks, 'bookmark-reorder', { key, targetKey, position }, normalize);
    await fs.writeFile(file + '.tmp', JSON.stringify(next));
    await fs.rename(file + '.tmp', file);
    bookmarks = JSON.parse(await fs.readFile(file, 'utf8'));
  };
  const titles = parent => bookmarkItems(bookmarks, parent, 0).map(item => item.title);
  await reorder('https://example.com/a', 'https://example.com/b', 'after');
  assert.deepEqual(titles(undefined), ['乙', '甲', '文件夹']);
  await reorder('https://example.com/d', 'https://example.com/c', 'before');
  assert.deepEqual(titles('folder'), ['子文件夹', '丁', '丙']);
  await reorder('https://example.com/b', 'nested', 'inside');
  assert.deepEqual(titles('nested'), ['<标题 & 名称>', '乙']);
  await reorder('https://example.com/c', 'https://example.com/a', 'after');
  assert.deepEqual(titles(undefined), ['甲', '丙', '文件夹']);
  assert.equal(bookmarks.find(item => item.title === '丙').parentId, undefined);
  await reorder('folder', 'https://example.com/a', 'before');
  assert.deepEqual(titles(undefined), ['文件夹', '甲', '丙']);
  assert.deepEqual(titles('nested'), ['<标题 & 名称>', '乙']);
  await reorder('folder', 'https://example.com/c', 'after');
  for (const [targetKey, position] of [['nested', 'inside'], ['https://example.com/b', 'before']]) {
    assert.throws(() => updateBookmarks(bookmarks, 'bookmark-reorder', { key: 'folder', targetKey, position }, normalize), /子文件夹/);
  }
  assert.throws(() => updateBookmarks(bookmarks, 'bookmark-reorder', { key: 'https://example.com/a', targetKey: 'https://example.com/c', position: 'inside' }, normalize), /有效/);
  assert.equal(updateBookmarks(bookmarks, 'bookmark-reorder', { key: 'unknown', targetKey: 'folder', position: 'inside' }, normalize), bookmarks);
  assert.equal(updateBookmarks(bookmarks, 'bookmark-reorder', { key: 'folder', targetKey: 'folder', position: 'inside' }, normalize), bookmarks);
  const tree = bookmarkItems(bookmarks, undefined, 0);
  assert.equal(tree[2].children[0].children[0].url, 'https://example.com/e?q=1&lang=zh');
  assert.equal(tree[2].children[0].children[0].title, '<标题 & 名称>');
  assert.deepEqual(bookmarkItems(bookmarks, undefined, 1).map(item => item.title), ['丙', '文件夹']);
  const htmlFile = path.join(directory, 'bookmarks.html');
  await fs.writeFile(htmlFile, exportBookmarks(bookmarks));
  const imported = await importBookmarks(await fs.readFile(htmlFile, 'utf8'), normalize);
  const content = items => items.map(item => ({ title: item.title, url: item.url, ...(item.children && { children: content(item.children) }) }));
  assert.deepEqual(content(bookmarkItems(imported, undefined, 0)), content(tree));
  const original = bookmarks.find(item => item.url === 'https://example.com/a');
  const renamed = updateBookmarks(bookmarks, 'bookmark-rename', { key: original.url, title: '  新名称  ' }, normalize);
  await fs.writeFile(file, JSON.stringify(renamed));
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(saved.find(item => item.url === original.url), { ...original, title: '新名称' });
  assert.deepEqual(saved.map(item => item.id ?? item.url), bookmarks.map(item => item.id ?? item.url));
  const renamedFolder = updateBookmarks(saved, 'bookmark-rename', { key: 'folder', title: '新文件夹名称' }, normalize);
  assert.equal(renamedFolder.find(item => item.id === 'folder').title, '新文件夹名称');
  assert.deepEqual(renamedFolder.filter(item => item.parentId === 'folder'), saved.filter(item => item.parentId === 'folder'));
  assert.throws(() => updateBookmarks(saved, 'bookmark-rename', { key: original.url, title: '  ' }, normalize), /名称/);
  console.log('通过书签排序、跨目录移动、循环目录校验、持久化及导入导出集成验证');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
