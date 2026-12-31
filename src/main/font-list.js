const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fsp = fs.promises;
const FONT_EXT = new Set(['.ttf', '.otf', '.ttc', '.otc']);
let cache = null;
let pending = null;

// 系统字体目录 + 用户自行安装的字体目录（Windows 10+ 用户级安装落在 LOCALAPPDATA）。
function fontDirectories() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows';
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [path.join(root, 'Fonts'), path.join(local, 'Microsoft', 'Windows', 'Fonts')];
  }
  if (process.platform === 'darwin') {
    return ['/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts')];
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.fonts'), path.join(xdg, 'fonts')];
}

async function collectFontFiles(dir, depth, out) {
  if (depth > 2) return out;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out; // 目录不存在或无权限时跳过
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await collectFontFiles(file, depth + 1, out);
    else if (FONT_EXT.has(path.extname(entry.name).toLowerCase())) out.push(file);
  }
  return out;
}

function decodeName(buf, platform) {
  if (platform === 3 || platform === 0) {
    let text = '';
    for (let i = 0; i + 1 < buf.length; i += 2) text += String.fromCharCode(buf.readUInt16BE(i));
    return text;
  }
  return buf.toString('latin1');
}

// 从 sfnt name 表挑一个最合适的字体族名：优先 Windows 平台、英文、nameID=1（Family）。
function pickFamily(buf) {
  const count = buf.readUInt16BE(2);
  const stringOffset = buf.readUInt16BE(4);
  let best = '';
  let bestScore = -1;
  for (let i = 0; i < count; i++) {
    const record = 6 + i * 12;
    if (record + 12 > buf.length) break;
    const platform = buf.readUInt16BE(record);
    const language = buf.readUInt16BE(record + 4);
    const nameId = buf.readUInt16BE(record + 6);
    const length = buf.readUInt16BE(record + 8);
    const offset = buf.readUInt16BE(record + 10);
    if (nameId !== 1 && nameId !== 16) continue;
    const start = stringOffset + offset;
    if (start + length > buf.length) continue;
    const text = decodeName(buf.subarray(start, start + length), platform).replace(/[\u0000-\u001f\r\n]+/g, ' ').trim().slice(0, 120);
    if (!text) continue;
    const score = (nameId === 1 ? 8 : 0) + (platform === 3 ? 4 : 0) +
      (language === 0x409 || language === 0 ? 3 : language === 0x804 ? 1 : 0);
    if (score > bestScore) { bestScore = score; best = text; }
  }
  return best;
}

// 只读取文件头部与 name 表，避免把整个字体文件读入内存。
async function readFontFamily(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
  } catch {
    return '';
  }
  try {
    const header = Buffer.alloc(16);
    if ((await handle.read(header, 0, 16, 0)).bytesRead < 12) return '';
    const tag = header.toString('latin1', 0, 4);
    const version = header.readUInt32BE(0);
    let dirOffset = 0;
    if (tag === 'ttcf') dirOffset = header.readUInt32BE(12);
    else if (version !== 0x00010000 && tag !== 'OTTO' && tag !== 'true' && tag !== 'typ1') return '';

    const dirHead = Buffer.alloc(12);
    if ((await handle.read(dirHead, 0, 12, dirOffset)).bytesRead < 12) return '';
    const count = dirHead.readUInt16BE(4);
    if (!count || count > 128) return '';
    const records = Buffer.alloc(count * 16);
    if ((await handle.read(records, 0, records.length, dirOffset + 12)).bytesRead < records.length) return '';
    let nameOffset = -1;
    let nameLength = 0;
    for (let i = 0; i < count; i++) {
      if (records.toString('latin1', i * 16, i * 16 + 4) === 'name') {
        nameOffset = records.readUInt32BE(i * 16 + 8);
        nameLength = records.readUInt32BE(i * 16 + 12);
        break;
      }
    }
    if (nameOffset < 0 || nameLength < 6 || nameLength > 1024 * 1024) return '';
    const name = Buffer.alloc(nameLength);
    if ((await handle.read(name, 0, nameLength, nameOffset)).bytesRead < nameLength) return '';
    return pickFamily(name);
  } catch {
    return '';
  } finally {
    await handle.close().catch(() => {});
  }
}

async function enumerate() {
  const files = [];
  for (const dir of fontDirectories()) await collectFontFiles(dir, 0, files);
  const names = new Set();
  const queue = files.slice();
  const workers = Array.from({ length: 16 }, async () => {
    while (queue.length) {
      const name = await readFontFamily(queue.pop());
      if (name) names.add(name);
    }
  });
  await Promise.all(workers);
  return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
}

// 结果在应用生命周期内缓存，并发调用合并为一次枚举。
async function listSystemFonts() {
  if (cache) return cache;
  if (!pending) pending = enumerate().then(result => { cache = result; return result; }).finally(() => { pending = null; });
  return pending;
}

module.exports = { listSystemFonts, fontDirectories, readFontFamily };
