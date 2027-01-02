'use strict';

// gopeed 适配器单测：注入假 spawn，不依赖真实二进制。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createGopeedAdapter, parseGopeedVersion, parseGopeedOutput, resolveGopeedFile, looksLikeGopeedHelp } = require('../src/main/download-engines/gopeed');
const { createControl } = require('../src/main/downloads');
const { t } = require('../src/main/i18n');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-gopeed-test-'));
}

// 假子进程：pid 故意留空，killTree 因此只会走 child.kill()（不会真的 taskkill 本机进程）。
function makeFakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.kills = 0;
  child.kill = () => {
    child.kills++;
    if (child.exitCode !== null) return;
    setImmediate(() => { child.exitCode = 0; child.emit('close', null, 'SIGTERM'); });
  };
  return child;
}

// script(args, index) 返回本次 spawn 的剧本
function makeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options) => {
    const index = calls.length;
    const plan = script(args, index) || {};
    calls.push({ command, args, options, plan });
    const child = makeFakeChild();
    if (plan.hang) {
      // 真实子进程会让事件循环保持存活；假子进程用 keepAlive 定时器模拟，被 kill 时清掉。
      const keepAlive = setInterval(() => {}, 1000);
      const originalKill = child.kill;
      child.kill = () => { clearInterval(keepAlive); originalKill(); };
    }
    setImmediate(() => {
      if (plan.onStart) plan.onStart(child);
      if (plan.stdout) child.stdout.emit('data', plan.stdout);
      if (plan.stderr) child.stderr.emit('data', plan.stderr);
      if (plan.error) { child.emit('error', plan.error); return; }
      if (plan.hang || plan.manual) return;
      const code = plan.code ?? 0;
      child.exitCode = code;
      child.emit('close', code, null);
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

function stagingDirOf(args) {
  return args[args.indexOf('-D') + 1];
}

function contextFor({ url, destination, spawn, control, progress, expectedSize = 0, connections, mimeType = 'application/octet-stream', command = 'gopeed' }) {
  return {
    url, destination, expectedSize, mimeType, cookies: [], userAgent: 'PetrelTest/1.0', proxy: '',
    command, control, progress: progress || (() => {}),
    ...(connections ? { connections } : {}),
  };
}

test('parseGopeedVersion 解析多种版本输出', () => {
  assert.equal(parseGopeedVersion('Gopeed v1.6.4'), '1.6.4');
  assert.equal(parseGopeedVersion('gopeed 1.6'), '1.6');
  assert.equal(parseGopeedVersion('GOPEED version v2.0.1\nbuilt with go1.22'), '2.0.1');
  assert.equal(parseGopeedVersion('gopeed'), '');
  assert.equal(parseGopeedVersion('something else 1.2.3'), '');
  assert.equal(parseGopeedVersion(undefined), '');
  // --help 判定必须同时含 gopeed 字样与 gopeed 的命令行特征（-D/-C 或 usage）
  assert.equal(looksLikeGopeedHelp('Usage: gopeed -D dir -C 4'), true);
  assert.equal(looksLikeGopeedHelp('gopeed downloader\n  -D string  download dir\n  -C int  connections'), true);
  assert.equal(looksLikeGopeedHelp('Usage: gopeed [flags]'), true);
  assert.equal(looksLikeGopeedHelp('usage: curl [options...]'), false);
  // 只有 -D/-C 或只有 usage、没有 gopeed 字样：不能当作 gopeed（别的 CLI 也可能有同名短选项）
  assert.equal(looksLikeGopeedHelp('  -D string  download dir\n  -C int  connections'), false);
  assert.equal(looksLikeGopeedHelp('Usage: other-tool -D dir -C 4'), false);
});

test('check：--version 成功即可用，且命令与参数不经 shell', async () => {
  const spawn = makeSpawn(() => ({ stdout: 'Gopeed v1.6.4\n' }));
  const adapter = createGopeedAdapter({ spawn });
  const result = await adapter.check('gopeed');
  assert.deepEqual(result, { available: true, version: '1.6.4', error: '' });
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(spawn.calls[0].args, ['--version']);
  assert.equal(spawn.calls[0].options.windowsHide, true);
  assert.equal(spawn.calls[0].options.shell, undefined);
});

test('check：--version 失败后依次退到 version 与 --help', async () => {
  const secondWins = makeSpawn((args, index) => (index === 0 ? { code: 1, stderr: 'unknown flag' } : { stdout: 'gopeed 1.7' }));
  assert.deepEqual(await createGopeedAdapter({ spawn: secondWins }).check('gopeed'), { available: true, version: '1.7', error: '' });
  assert.deepEqual(secondWins.calls.map(call => call.args[0]), ['--version', 'version']);

  const helpWins = makeSpawn((args, index) => (
    index < 2 ? { code: 1, stderr: 'unknown flag' } : { code: 0, stdout: 'Usage: gopeed -D dir -C 4 url' }
  ));
  assert.deepEqual(await createGopeedAdapter({ spawn: helpWins }).check('gopeed'), { available: true, version: '', error: '' });
  assert.deepEqual(helpWins.calls.map(call => call.args[0]), ['--version', 'version', '--help']);
});

test('check：ENOENT / 非 gopeed 输出 / 超时给出各自文案', async () => {
  const notFound = makeSpawn(() => ({ error: Object.assign(new Error('spawn gopeed ENOENT'), { code: 'ENOENT' }) }));
  const missing = await createGopeedAdapter({ spawn: notFound }).check('gopeed');
  assert.equal(missing.available, false);
  assert.equal(missing.error, t('downloadEngines.check.notFound', { engine: 'gopeed' }));
  // ENOENT 时不再徒劳重试其它参数
  assert.equal(notFound.calls.length, 1);

  const notGopeed = makeSpawn(() => ({ stdout: 'aria2 version 1.37.0' }));
  const wrong = await createGopeedAdapter({ spawn: notGopeed }).check('gopeed');
  assert.equal(wrong.available, false);
  assert.equal(wrong.error, t('downloadEngines.check.notRecognized', { engine: 'gopeed' }));

  const hanging = makeSpawn(() => ({ hang: true }));
  const timedOut = await createGopeedAdapter({ spawn: hanging, checkTimeoutMs: 30 }).check('gopeed');
  assert.equal(timedOut.available, false);
  assert.equal(timedOut.error, t('downloadEngines.check.timeout', { engine: 'gopeed' }));
  // 超时说明二进制挂死：不再尝试后续参数（否则最坏 3×timeout）
  assert.equal(hanging.calls.length, 1);

  // 别的 CLI 的 --help（仅 -D/-C、无 gopeed 字样）不能被当成 gopeed
  const otherCli = makeSpawn((args, index) => (
    index < 2 ? { code: 1, stderr: 'unknown command' } : { code: 0, stdout: 'Usage: other-tool -D dir -C 4 url' }
  ));
  const wrongHelp = await createGopeedAdapter({ spawn: otherCli }).check('gopeed');
  assert.equal(wrongHelp.available, false);
  assert.equal(wrongHelp.error, t('downloadEngines.check.notRecognized', { engine: 'gopeed' }));
  assert.equal(otherCli.calls.length, 3);
});

test('parseGopeedOutput 容忍进度条噪声与多个 JSON 对象', () => {
  const clean = parseGopeedOutput('{"status":"completed","files":[{"path":"/tmp/a.bin"}]}');
  assert.equal(clean.ok, true);
  assert.equal(clean.status, 'completed');
  assert.equal(clean.files.length, 1);

  const noisy = parseGopeedOutput('\r 12% [====>   ]\r 99% {"status":"completed","files":[{"relativePath":"a.bin"}]}\n');
  assert.equal(noisy.ok, true);
  assert.equal(noisy.files[0].relativePath, 'a.bin');

  const multi = parseGopeedOutput('{"progress":50}{"progress":90}{"status":"completed","files":[]}');
  assert.equal(multi.ok, true);
  assert.equal(multi.status, 'completed');

  const failed = parseGopeedOutput('{"status":"failed","files":[]}');
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'failed');

  const pathOnly = parseGopeedOutput('{"status":"completed","files":[{"path":"C:\\\\tmp\\\\b.bin"}]}');
  assert.equal(pathOnly.ok, true);
  assert.equal(pathOnly.files[0].path, 'C:\\tmp\\b.bin');

  const invalid = parseGopeedOutput('no json here {broken');
  assert.deepEqual(invalid, { ok: false, status: '', files: [] });
  assert.deepEqual(parseGopeedOutput(undefined), { ok: false, status: '', files: [] });

  // 以 '}' 开头的畸形输入必须立刻返回（历史实现会在 raw[0] === '}' 上死循环卡死主进程）
  for (const malformed of ['}', '}x', '}}}', '}abc}', '}'.repeat(8192), '\r} }} noise']) {
    assert.deepEqual(parseGopeedOutput(malformed), { ok: false, status: '', files: [] }, '畸形输入：' + malformed.slice(0, 10));
  }
  // 畸形噪声在前、合法对象在中间时仍应解析成功
  const mixed = parseGopeedOutput('}}}x{"status":"completed","files":[{"relativePath":"a.bin"}]}}');
  assert.equal(mixed.ok, true);
  assert.equal(mixed.files[0].relativePath, 'a.bin');
});

test('resolveGopeedFile 支持绝对路径 / 相对路径 / 目录兜底 / 同名优先', () => {
  const dir = makeTempDir();
  const stagingDir = path.join(dir, 'staging');
  fs.mkdirSync(path.join(stagingDir, 'nested'), { recursive: true });
  const wanted = path.join(stagingDir, 'wanted.bin');
  const bigger = path.join(stagingDir, 'nested', 'bigger.bin');
  const outside = path.join(dir, 'outside.bin');
  fs.writeFileSync(wanted, Buffer.alloc(10, 1));
  fs.writeFileSync(bigger, Buffer.alloc(4096, 2));
  fs.writeFileSync(outside, Buffer.alloc(2048, 3));
  fs.writeFileSync(path.join(stagingDir, '.hidden.bin'), Buffer.alloc(9999, 4));

  // 绝对路径
  assert.equal(resolveGopeedFile({ stagingDir, destination: path.join(dir, 'x.bin'), files: [{ path: outside }] }), outside);
  // 相对路径
  assert.equal(
    resolveGopeedFile({ stagingDir, destination: path.join(dir, 'x.bin'), files: [{ relativePath: 'nested/bigger.bin' }] }),
    bigger,
  );
  // 无 files → 扫描目录取最大（.hidden.bin 被跳过）
  assert.equal(resolveGopeedFile({ stagingDir, destination: path.join(dir, 'x.bin'), files: [] }), bigger);
  // 同名优先
  assert.equal(resolveGopeedFile({ stagingDir, destination: wanted, files: [] }), wanted);
  // 空目录
  const empty = path.join(dir, 'empty');
  fs.mkdirSync(empty);
  assert.equal(resolveGopeedFile({ stagingDir: empty, destination: path.join(dir, 'x.bin'), files: [] }), '');
  // 传入的路径不存在时回落到目录扫描
  assert.equal(
    resolveGopeedFile({ stagingDir, destination: path.join(dir, 'x.bin'), files: [{ path: path.join(dir, 'ghost.bin') }] }),
    bigger,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('transfer 全流程：参数正确、产物落地、staging 清理、进度可达终值', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'artifact.bin');
  const payload = Buffer.from('gopeed-payload-contents');
  const spawn = makeSpawn(args => ({
    manual: true,
    onStart: child => {
      const staging = stagingDirOf(args);
      fs.mkdirSync(path.join(staging, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(staging, 'sub', 'artifact.bin'), payload);
      child.stdout.emit('data', JSON.stringify({ status: 'completed', files: [{ relativePath: 'sub/artifact.bin', size: payload.length }] }));
      // 稍微延迟退出，让 250ms 的目录轮询至少采到一次进度
      setTimeout(() => { child.exitCode = 0; child.emit('close', 0, null); }, 300);
    },
  }));
  const adapter = createGopeedAdapter({ spawn });
  const control = createControl();
  const samples = [];
  const size = await adapter.transfer(contextFor({
    url: 'https://example.com/artifact.bin', destination, spawn, control,
    progress: sample => samples.push(sample), expectedSize: payload.length, connections: 12,
  }));
  assert.equal(size, payload.length);
  assert.deepEqual(fs.readFileSync(destination), payload);
  // 并发连接数被 clamp 到 8
  const args = spawn.calls[0].args;
  assert.equal(args[args.indexOf('-C') + 1], '8');
  assert.ok(args.includes('--format'));
  assert.ok(args.includes('json'));
  assert.equal(args.at(-1), 'https://example.com/artifact.bin');
  assert.equal(spawn.calls[0].options.windowsHide, true);
  // staging 目录随 finally 清理，只剩目标文件
  assert.deepEqual(fs.readdirSync(directory), ['artifact.bin']);
  assert.ok(samples.length >= 1);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('transfer 失败矩阵：status 非 completed / 非 0 退出 / 无产物 / 空产物', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'out.bin');

  const run = async (script, { expectedSize = 0 } = {}) => {
    const spawn = makeSpawn(script);
    const adapter = createGopeedAdapter({ spawn });
    return adapter.transfer(contextFor({
      url: 'https://example.com/out.bin', destination, spawn, control: createControl(), expectedSize,
    })).then(size => ({ ok: true, size }), error => ({ ok: false, code: error.code }));
  };

  const statusFailed = await run(args => ({
    stdout: '{"status":"failed","files":[]}',
  }));
  assert.deepEqual(statusFailed, { ok: false, code: 'fatal' });

  const exitOne = await run(() => ({ code: 1, stderr: 'boom' }));
  assert.deepEqual(exitOne, { ok: false, code: 'failed' });

  const timeoutText = await run(() => ({ code: 7, stderr: 'context deadline exceeded' }));
  assert.deepEqual(timeoutText, { ok: false, code: 'timeout' });

  const noFile = await run(() => ({ stdout: '{"status":"completed","files":[]}' }));
  assert.deepEqual(noFile, { ok: false, code: 'fatal' });

  const emptyFile = await run(args => ({
    onStart: () => {
      const staging = stagingDirOf(args);
      fs.writeFileSync(path.join(staging, 'out.bin'), Buffer.alloc(0));
    },
    stdout: JSON.stringify({ status: 'completed', files: [{ relativePath: 'out.bin', size: 0 }] }),
  }), { expectedSize: 128 });
  assert.deepEqual(emptyFile, { ok: false, code: 'sizeMismatch' });
  assert.equal(fs.existsSync(destination), false);
  // 任何失败都不留暂存目录
  assert.deepEqual(fs.readdirSync(directory), []);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('transfer 取消：kill 子进程并抛 cancelled', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'hang.bin');
  const spawn = makeSpawn(() => ({ hang: true }));
  const adapter = createGopeedAdapter({ spawn });
  const control = createControl();
  const running = adapter.transfer(contextFor({
    url: 'https://example.com/hang.bin', destination, spawn, control,
  })).then(size => ({ ok: true, size }), error => ({ ok: false, code: error.code }));
  await new Promise(resolve => setTimeout(resolve, 40));
  control.cancel();
  const result = await running;
  assert.deepEqual(result, { ok: false, code: 'cancelled' });
  assert.ok(spawn.calls.length >= 1);
  assert.deepEqual(fs.readdirSync(directory), []);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('transfer 暂停后恢复：清空 staging 重新 spawn', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'resume.bin');
  const payload = Buffer.from('after-resume');
  const seenDirs = [];
  const spawn = makeSpawn((args, index) => {
    const staging = stagingDirOf(args);
    if (index === 0) {
      return {
        hang: true,
        onStart: () => {
          fs.writeFileSync(path.join(staging, 'partial-file.bin'), Buffer.alloc(64, 7));
        },
      };
    }
    return {
      onStart: child => {
        // 第二次 spawn 时目录必须已被清空
        seenDirs.push(fs.readdirSync(staging));
        fs.writeFileSync(path.join(staging, 'resume.bin'), payload);
        child.stdout.emit('data', JSON.stringify({ status: 'completed', files: [{ relativePath: 'resume.bin' }] }));
      },
    };
  });
  const adapter = createGopeedAdapter({ spawn });
  const control = createControl();
  const running = adapter.transfer(contextFor({
    url: 'https://example.com/resume.bin', destination, spawn, control, expectedSize: payload.length,
  }));
  await new Promise(resolve => setTimeout(resolve, 40));
  control.pause();
  await new Promise(resolve => setTimeout(resolve, 40));
  control.resume();
  const size = await running;
  assert.equal(size, payload.length);
  assert.equal(spawn.calls.length, 2);
  assert.deepEqual(seenDirs, [[]], '恢复后重下的 staging 必须是空的');
  assert.deepEqual(fs.readFileSync(destination), payload);
  assert.deepEqual(fs.readdirSync(directory), ['resume.bin']);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('supports：无 cookie 无代理才返回 true', () => {
  const adapter = createGopeedAdapter({ spawn: () => makeFakeChild() });
  assert.equal(adapter.supportsCredentials, false);
  assert.equal(adapter.envVar, 'PETREL_GOPEED');
  assert.equal(adapter.supports({ url: 'https://example.com', cookies: null, proxy: '' }), true);
  assert.equal(adapter.supports({ url: 'https://example.com', cookies: [], proxy: '' }), true);
  assert.equal(adapter.supports({ url: 'https://example.com', cookies: [{ name: 'a', value: 'b' }], proxy: '' }), false);
  assert.equal(adapter.supports({ url: 'https://example.com', cookies: [], proxy: 'http://127.0.0.1:7890' }), false);
  assert.equal(adapter.supports({ url: 'https://example.com', cookies: null, proxy: 'socks5://127.0.0.1:1080' }), false);
});
