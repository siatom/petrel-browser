'use strict';

// 外部下载引擎自动安装器：目前只负责 aria2c（curl 已是主流操作系统自带，不提供下载安装）。
// 版本不固定：安装时查询 GitHub 上 aria2/aria2 的最新正式发布，按平台/架构匹配官方 Windows 压缩包，
// 仅允许从 aria2 官方仓库的发布地址下载，提取白名单文件到 userData/engines/aria2c/<version>/。
// 安全约定：URL 只来自内置接口与官方下载前缀，不接受外部输入；若接口返回 SHA-256 digest 则强制校验；
// ZIP 解析限制大小与压缩方法；解压后的可执行文件还需由调用方执行一次 `--version` 探测确认可用后才生效。
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const API_TIMEOUT_MS = 30 * 1000;

const RELEASE_API_URL = 'https://api.github.com/repos/aria2/aria2/releases/latest';
const DOWNLOAD_PREFIX = 'https://github.com/aria2/aria2/releases/download/';

// 可自动安装的引擎与各平台/架构对应的官方发布包文件名特征（aria2 仅发布 Windows 构建）。
const INSTALL_TARGETS = {
  aria2c: {
    executable: 'aria2c.exe',
    files: ['aria2c.exe'],
    assetPatterns: {
      'win32-x64': /-win-64bit-build\d*\.zip$/i,
      'win32-ia32': /-win-32bit-build\d*\.zip$/i,
    },
  },
};

function installError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function resolveInstallTarget(id, platform = process.platform, arch = process.arch) {
  const engine = INSTALL_TARGETS[id];
  if (!engine) return null;
  const assetPattern = engine.assetPatterns[platform + '-' + arch];
  if (!assetPattern) return null;
  return { id, executable: engine.executable, files: engine.files.slice(), assetPattern };
}

function fetchTimeout(ms) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

// 查询最新正式发布：失败、非对象或缺少 tag 一律按下载失败处理。
async function fetchLatestRelease(fetchImpl) {
  const signal = fetchTimeout(API_TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(RELEASE_API_URL, {
      redirect: 'follow',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Petrel',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw installError('download');
  }
  if (!response || !response.ok) throw installError('download');
  let release;
  try {
    release = await response.json();
  } catch {
    throw installError('download');
  }
  if (!release || typeof release !== 'object' || Array.isArray(release) || typeof release.tag_name !== 'string') {
    throw installError('download');
  }
  return release;
}

// tag（如 release-1.37.0）转为可展示、可作目录名的版本号；去掉 release-/v 前缀并过滤非法字符。
function parseVersion(tag) {
  const version = String(tag || '').trim().replace(/^(?:release-|v)/i, '').replace(/[^0-9A-Za-z._-]/g, '_').replace(/^\.+/, '');
  return version || 'latest';
}

// 在发布资产中挑选匹配当前平台/架构的 ZIP；下载地址必须位于 aria2 官方发布前缀下。
// digest 仅在接口给出 sha256 时启用校验；给出无法识别的摘要时按失败处理（不静默跳过校验）。
function selectAsset(release, target) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const asset = assets.find(item => item && typeof item.name === 'string' && target.assetPattern.test(item.name));
  if (!asset) throw installError('download');
  const url = asset.browser_download_url;
  if (typeof url !== 'string' || !url.startsWith(DOWNLOAD_PREFIX) || !url.toLowerCase().endsWith('.zip')) {
    throw installError('download');
  }
  let digest = '';
  if (asset.digest != null && asset.digest !== '') {
    const match = typeof asset.digest === 'string' && /^sha256:([0-9a-f]{64})$/i.exec(asset.digest.trim());
    if (!match) throw installError('download');
    digest = match[1].toLowerCase();
  }
  return { url, digest, version: parseVersion(release.tag_name) };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index++) crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// 极简 ZIP 提取：只支持 store/deflate、不支持 ZIP64/加密；仅解出白名单内的 basename 文件。
function extractZipEntries(buffer, wanted) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || !Array.isArray(wanted) || !wanted.length) {
    throw installError('archive');
  }
  const minEocd = Math.max(0, buffer.length - 22 - 0xffff);
  let eocd = -1;
  for (let index = buffer.length - 22; index >= minEocd; index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw installError('archive');
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || cdDisk !== 0 || entryCount === 0 || entryCount === 0xffff ||
      cdSize === 0xffffffff || cdOffset === 0xffffffff ||
      cdOffset + cdSize > buffer.length || cdOffset + cdSize > eocd) {
    throw installError('archive');
  }
  const found = new Map();
  const wantedSet = new Set(wanted);
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > cdEnd || buffer.readUInt32LE(cursor) !== 0x02014b50) throw installError('archive');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const nameEnd = cursor + 46 + nameLength;
    if (nameEnd + extraLength + commentLength > cdEnd) throw installError('archive');
    const name = buffer.toString('utf8', cursor + 46, nameEnd);
    cursor = nameEnd + extraLength + commentLength;
    if (flags & 1) throw installError('archive');
    if (!name || name.endsWith('/')) continue;
    const base = name.replace(/\\/g, '/').split('/').pop();
    if (!wantedSet.has(base) || found.has(base)) continue;
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || uncompressedSize > MAX_ENTRY_BYTES) {
      throw installError('archive');
    }
    if (method !== 0 && method !== 8) throw installError('archive');
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw installError('archive');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buffer.length) throw installError('archive');
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    let data;
    try {
      data = method === 0
        ? Buffer.from(compressed)
        : zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, uncompressedSize) });
    } catch {
      throw installError('archive');
    }
    if (data.length !== uncompressedSize || crc32(data) !== expectedCrc) throw installError('archive');
    found.set(base, data);
  }
  for (const name of wanted) if (!found.has(name)) throw installError('archive');
  return found;
}

function defaultFetch(url, options) {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') return electron.net.fetch(url, options);
  } catch {}
  if (typeof globalThis.fetch === 'function') return globalThis.fetch(url, options);
  return Promise.reject(new Error('fetch unavailable'));
}

async function downloadArchive(url, fetchImpl) {
  const signal = fetchTimeout(DOWNLOAD_TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'follow', ...(signal ? { signal } : {}) });
  } catch {
    throw installError('download');
  }
  if (!response || !response.ok) throw installError('download');
  let buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch {
    throw installError('download');
  }
  if (!buffer.length || buffer.length > MAX_ARCHIVE_BYTES) throw installError('download');
  return buffer;
}

function createEngineInstaller(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : defaultFetch;
  const userDataPath = options.userDataPath;

  function supported(id) {
    return !!resolveInstallTarget(id, platform, arch);
  }

  async function install(id) {
    const target = resolveInstallTarget(id, platform, arch);
    if (!target) throw installError('unsupported');
    const root = typeof userDataPath === 'function' ? userDataPath() : userDataPath;
    if (!root) throw installError('write');

    const release = await fetchLatestRelease(fetchImpl);
    const asset = selectAsset(release, target);
    const archive = await downloadArchive(asset.url, fetchImpl);
    if (asset.digest) {
      const actual = createHash('sha256').update(archive).digest('hex');
      if (actual !== asset.digest) throw installError('checksum');
    }
    const files = extractZipEntries(archive, target.files);

    const baseDir = path.join(root, 'engines');
    const targetDir = path.join(baseDir, id, asset.version);
    const staging = path.join(baseDir, '.staging-' + id + '-' + process.pid + '-' + Date.now());
    try {
      await fs.mkdir(staging, { recursive: true });
      for (const [name, data] of files) await fs.writeFile(path.join(staging, name), data);
      if (platform !== 'win32') await fs.chmod(path.join(staging, target.executable), 0o755);
      await fs.rm(targetDir, { recursive: true, force: true });
      await fs.mkdir(path.dirname(targetDir), { recursive: true });
      await fs.rename(staging, targetDir);
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      if (error && ['unsupported', 'download', 'checksum', 'archive'].includes(error.code)) throw error;
      throw installError('write');
    }
    return {
      executablePath: path.join(targetDir, target.executable),
      version: asset.version,
      directory: targetDir,
    };
  }

  return { supported, install };
}

module.exports = {
  createEngineInstaller,
  resolveInstallTarget,
  extractZipEntries,
  crc32,
};
