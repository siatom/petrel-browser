'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');

const {
  createEngineInstaller, resolveInstallTarget, extractZipEntries, crc32,
} = require('../src/main/download-engine-installer');

const API_URL = 'https://api.github.com/repos/aria2/aria2/releases/latest';
const RELEASE_BASE = 'https://github.com/aria2/aria2/releases/download/release-9.9.9-test/';

function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data ?? '');
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0;
    const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = entry.crc ?? crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    name.copy(cd, 46);
    chunks.push(local, compressed);
    central.push(cd);
    offset += local.length + compressed.length;
  }
  const cdBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuffer, eocd]);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function okBufferResponse(buffer) {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  };
}

function jsonResponse(body, { ok = true, status = 200, failJson = false } = {}) {
  return {
    ok,
    status,
    json: async () => {
      if (failJson) throw new Error('invalid json');
      return body;
    },
  };
}

function releaseFor(assets, tag = 'release-9.9.9-test') {
  return {
    tag_name: tag,
    assets: assets.map(asset => ({ browser_download_url: RELEASE_BASE + asset.name, ...asset })),
  };
}

function win64Asset(extra = {}) {
  return { name: 'aria2-9.9.9-win-64bit-build1.zip', ...extra };
}

function win32Asset(extra = {}) {
  return { name: 'aria2-9.9.9-win-32bit-build1.zip', ...extra };
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options, calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

// 默认路由：接口返回给定 release，下载地址返回给定 ZIP 内容。
function routedFetch(release, archive, { download } = {}) {
  return fakeFetch(url => {
    if (url === API_URL) return typeof release === 'function' ? release() : jsonResponse(release);
    if (typeof download === 'function') return download(url);
    if (url.startsWith(RELEASE_BASE) || url === RELEASE_BASE + 'aria2-9.9.9-win-64bit-build1.zip' ||
        url === RELEASE_BASE + 'aria2-9.9.9-win-32bit-build1.zip') {
      return okBufferResponse(archive);
    }
    throw new Error('unexpected url ' + url);
  });
}

test('resolveInstallTarget：只支持 aria2c 的 Windows x64/ia32，不固定版本；curl 不再提供安装', () => {
  const aria264 = resolveInstallTarget('aria2c', 'win32', 'x64');
  assert.equal(aria264.executable, 'aria2c.exe');
  assert.deepEqual(aria264.files, ['aria2c.exe']);
  assert.equal(aria264.assetPattern.test('aria2-1.37.0-win-64bit-build1.zip'), true);
  assert.equal(aria264.assetPattern.test('aria2-1.38.0-win-64bit-build1.zip'), true);
  assert.equal(aria264.assetPattern.test('aria2-1.37.0-win-32bit-build1.zip'), false);
  assert.equal(aria264.assetPattern.test('aria2-1.37.0-aarch64-linux-android-build1.zip'), false);
  // 不再绑定固定版本/固定校验值
  assert.equal('version' in aria264, false);
  assert.equal('sha256' in aria264, false);
  assert.equal('url' in aria264, false);

  const aria232 = resolveInstallTarget('aria2c', 'win32', 'ia32');
  assert.equal(aria232.assetPattern.test('aria2-1.37.0-win-32bit-build1.zip'), true);
  assert.equal(aria232.assetPattern.test('aria2-1.37.0-win-64bit-build1.zip'), false);

  assert.equal(resolveInstallTarget('aria2c', 'win32', 'arm64'), null);
  assert.equal(resolveInstallTarget('aria2c', 'darwin', 'x64'), null);
  assert.equal(resolveInstallTarget('aria2c', 'darwin', 'arm64'), null);
  assert.equal(resolveInstallTarget('aria2c', 'linux', 'x64'), null);
  assert.equal(resolveInstallTarget('curl', 'win32', 'x64'), null);
  assert.equal(resolveInstallTarget('curl', 'win32', 'arm64'), null);
  assert.equal(resolveInstallTarget('gopeed', 'win32', 'x64'), null);
  assert.equal(resolveInstallTarget('unknown', 'win32', 'x64'), null);
});

test('extractZipEntries：支持 store/deflate，按白名单 basename 扁平提取并忽略其它文件', () => {
  const zip = buildZip([
    { name: 'pkg/', data: '', method: 0 },
    { name: 'pkg/bin/tool.exe', data: 'MZ-deflated', method: 8 },
    { name: 'pkg/bin/lib.dll', data: 'dll-stored', method: 0 },
    { name: 'pkg/README.txt', data: 'ignored', method: 8 },
  ]);
  const files = extractZipEntries(zip, ['tool.exe', 'lib.dll']);
  assert.equal(files.get('tool.exe').toString(), 'MZ-deflated');
  assert.equal(files.get('lib.dll').toString(), 'dll-stored');
  assert.equal(files.size, 2);
});

test('extractZipEntries：缺失白名单文件、校验错误、加密、非法压缩方法、非 ZIP 输入一律拒绝', () => {
  const zip = buildZip([{ name: 'pkg/tool.exe', data: 'hello', method: 0 }]);
  assert.throws(() => extractZipEntries(zip, ['missing.exe']), error => error.code === 'archive');

  const badCrc = Buffer.from(zip);
  const dataStart = 30 + Buffer.byteLength('pkg/tool.exe', 'utf8');
  badCrc[dataStart] ^= 0xff;
  assert.throws(() => extractZipEntries(badCrc, ['tool.exe']), error => error.code === 'archive');

  const encrypted = buildZip([{ name: 'pkg/tool.exe', data: 'hello', method: 0, flags: 1 }]);
  assert.throws(() => extractZipEntries(encrypted, ['tool.exe']), error => error.code === 'archive');

  const unsupported = buildZip([{ name: 'pkg/tool.exe', data: 'hello', method: 99 }]);
  assert.throws(() => extractZipEntries(unsupported, ['tool.exe']), error => error.code === 'archive');

  assert.throws(() => extractZipEntries(Buffer.from('not a zip'), ['tool.exe']), error => error.code === 'archive');
  assert.throws(() => extractZipEntries(Buffer.alloc(0), ['tool.exe']), error => error.code === 'archive');
});

test('createEngineInstaller：查询最新 release 后挑选当前平台包，解压到 userData/engines 并支持覆盖重装', async () => {
  const zip = buildZip([
    { name: 'aria2-9.9.9/aria2c.exe', data: 'MZ test binary', method: 8 },
    { name: 'aria2-9.9.9/README.txt', data: 'ignored', method: 8 },
  ]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-installer-'));
  const release = releaseFor([
    win32Asset(),
    win64Asset(),
    { name: 'aria2-9.9.9-aarch64-linux-android-build1.zip' },
    { name: 'aria2-9.9.9.tar.gz' },
  ]);
  const fetchImpl = routedFetch(release, zip);
  const installer = createEngineInstaller({
    userDataPath: directory, platform: 'win32', arch: 'x64', fetch: fetchImpl,
  });
  assert.equal(installer.supported('aria2c'), true);
  assert.equal(installer.supported('curl'), false);

  const result = await installer.install('aria2c');
  const expected = path.join(directory, 'engines', 'aria2c', '9.9.9-test', 'aria2c.exe');
  assert.equal(result.executablePath, expected);
  assert.equal(result.version, '9.9.9-test');
  assert.equal(fs.readFileSync(expected, 'utf8'), 'MZ test binary');
  assert.deepEqual(fs.readdirSync(path.dirname(expected)), ['aria2c.exe']);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].url, API_URL);
  assert.equal(fetchImpl.calls[0].options.headers.Accept, 'application/vnd.github+json');
  assert.equal(fetchImpl.calls[0].options.headers['User-Agent'], 'Petrel');
  assert.equal(fetchImpl.calls[1].url, RELEASE_BASE + 'aria2-9.9.9-win-64bit-build1.zip');
  assert.deepEqual(fs.readdirSync(path.join(directory, 'engines')), ['aria2c']);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'engines', 'aria2c')), ['9.9.9-test']);

  // 覆盖重装：旧目录内多余文件被清理
  fs.writeFileSync(path.join(path.dirname(expected), 'stale.txt'), 'old');
  await installer.install('aria2c');
  assert.deepEqual(fs.readdirSync(path.dirname(expected)), ['aria2c.exe']);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('createEngineInstaller：32 位平台选 32 位包；新版本发布后目录跟随最新 tag；带 sha256 digest 时校验', async () => {
  const zip = buildZip([{ name: 'aria2-1.40.0/aria2c.exe', data: 'MZ 32bit', method: 8 }]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-installer-'));
  const release = releaseFor([
    { name: 'aria2-1.40.0-win-64bit-build1.zip' },
    { name: 'aria2-1.40.0-win-32bit-build1.zip', digest: 'sha256:' + sha256(zip) },
  ], 'release-1.40.0');
  const fetchImpl = routedFetch(release, zip);
  const installer = createEngineInstaller({
    userDataPath: directory, platform: 'win32', arch: 'ia32', fetch: fetchImpl,
  });
  const result = await installer.install('aria2c');
  assert.equal(result.version, '1.40.0');
  assert.equal(result.executablePath, path.join(directory, 'engines', 'aria2c', '1.40.0', 'aria2c.exe'));
  assert.equal(fetchImpl.calls[1].url, RELEASE_BASE + 'aria2-1.40.0-win-32bit-build1.zip');
  assert.equal(fs.readFileSync(result.executablePath, 'utf8'), 'MZ 32bit');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('createEngineInstaller：digest 不匹配、接口/下载失败、无匹配资产、非官方地址、包损坏分别报错且不落盘', async () => {
  const zip = buildZip([{ name: 'pkg/aria2c.exe', data: 'MZ test binary', method: 8 }]);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-installer-'));
  const make = (fetchImpl, overrides = {}) => createEngineInstaller({
    userDataPath: directory, platform: 'win32', arch: 'x64', fetch: fetchImpl, ...overrides,
  });

  const badDigest = make(routedFetch(releaseFor([
    win64Asset({ digest: 'sha256:' + '0'.repeat(64) }),
  ]), zip));
  await assert.rejects(badDigest.install('aria2c'), error => error.code === 'checksum');
  assert.equal(fs.existsSync(path.join(directory, 'engines')), false);

  const apiHttpError = make(fakeFetch(() => jsonResponse({}, { ok: false, status: 403 })));
  await assert.rejects(apiHttpError.install('aria2c'), error => error.code === 'download');

  const apiNetworkError = make(fakeFetch(() => { throw new Error('network down'); }));
  await assert.rejects(apiNetworkError.install('aria2c'), error => error.code === 'download');

  const apiBadJson = make(fakeFetch(() => jsonResponse(null, { failJson: true })));
  await assert.rejects(apiBadJson.install('aria2c'), error => error.code === 'download');

  const apiNoTag = make(fakeFetch(() => jsonResponse({ assets: [] })));
  await assert.rejects(apiNoTag.install('aria2c'), error => error.code === 'download');

  const downloadHttpError = make(routedFetch(releaseFor([win64Asset()]), zip, {
    download: () => ({ ok: false, status: 404, arrayBuffer: async () => Buffer.alloc(0) }),
  }));
  await assert.rejects(downloadHttpError.install('aria2c'), error => error.code === 'download');

  // 发布里没有当前架构的包：只请求接口，不下载
  const noAssetFetch = routedFetch(releaseFor([{ name: 'aria2-9.9.9-win-32bit-build1.zip' }]), zip);
  const noAsset = make(noAssetFetch);
  await assert.rejects(noAsset.install('aria2c'), error => error.code === 'download');
  assert.equal(noAssetFetch.calls.length, 1);

  // 资产地址不在 aria2 官方发布前缀下：拒绝且不下载
  const foreignFetch = fakeFetch(url => {
    if (url === API_URL) {
      return jsonResponse({ tag_name: 'release-9.9.9-test', assets: [
        { name: 'aria2-9.9.9-win-64bit-build1.zip', browser_download_url: 'https://evil.test/aria2-win-64bit.zip' },
      ] });
    }
    throw new Error('should not download');
  });
  const foreign = make(foreignFetch);
  await assert.rejects(foreign.install('aria2c'), error => error.code === 'download');
  assert.equal(foreignFetch.calls.length, 1);

  const unknownDigest = make(routedFetch(releaseFor([
    win64Asset({ digest: 'sha512:' + 'a'.repeat(128) }),
  ]), zip));
  await assert.rejects(unknownDigest.install('aria2c'), error => error.code === 'download');

  const missingFileZip = buildZip([{ name: 'pkg/README.txt', data: 'no exe', method: 8 }]);
  const badArchive = make(routedFetch(releaseFor([win64Asset()]), missingFileZip));
  await assert.rejects(badArchive.install('aria2c'), error => error.code === 'archive');

  const unsupported = make(fakeFetch(() => { throw new Error('should not fetch'); }), {
    platform: 'darwin', arch: 'arm64',
  });
  assert.equal(unsupported.supported('aria2c'), false);
  await assert.rejects(unsupported.install('aria2c'), error => error.code === 'unsupported');

  const curl = make(fakeFetch(() => { throw new Error('should not fetch'); }));
  assert.equal(curl.supported('curl'), false);
  await assert.rejects(curl.install('curl'), error => error.code === 'unsupported');
  assert.equal(fs.existsSync(path.join(directory, 'engines')), false);
  fs.rmSync(directory, { recursive: true, force: true });
});
