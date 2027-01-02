'use strict';

// curl 适配器单测（注入假 spawn，不依赖本机 curl）：
// 覆盖单流「暂停恰好落在已下完」与续传遇 416 且文件已完整的兜底分支。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCurlAdapter } = require('../src/main/download-engines/curl');
const { createControl } = require('../src/main/downloads');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'petrel-curl-adapter-'));
}

// curl -K 配置文件里的字符串是 quote() 转义过的，这里还原单行路径值。
function unquote(value) {
  return value.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function readConfig(configPath) {
  const text = fs.readFileSync(configPath, 'utf8');
  const output = /^output = "(.+)"$/m.exec(text);
  return {
    text,
    output: output ? unquote(output[1]) : '',
    isProbe: /^range = "0-0"$/m.test(text),
    resumed: /^continue-at = "-"$/m.test(text),
  };
}

// script({ config, index }) 返回本次 spawn 的剧本；不给 code 表示「保持运行，等 control.pause()/cancel() 结束」。
function makeSpawn(script) {
  const calls = [];
  const spawn = (command, args) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {
      if (child.exitCode !== null) return;
      setImmediate(() => { child.exitCode = 0; child.emit('close', null, 'SIGTERM'); });
    };
    const config = readConfig(args[1]);
    calls.push({ command, args, config });
    const plan = script({ config, index: calls.length - 1 }) || {};
    setImmediate(() => {
      if (plan.write) fs.appendFileSync(config.output, plan.write);
      if (plan.stdout) child.stdout.emit('data', plan.stdout);
      if (plan.after) plan.after();
      if (plan.code !== undefined) {
        child.exitCode = plan.code;
        child.emit('close', plan.code, null);
      }
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

function contextFor({ destination, control, spawn, expectedSize }) {
  const adapter = createCurlAdapter({
    spawn, platform: process.platform, env: {},
    limits: { pollInterval: 20, connections: 4, minPartSize: 1024 * 1024, checkTimeoutMs: 2000 },
  });
  return {
    adapter,
    context: {
      url: 'http://example.com/f.bin', destination, expectedSize, mimeType: 'application/octet-stream',
      cookies: [], userAgent: 'PetrelTest/1.0', proxy: '', command: 'curl', control, progress: () => {},
    },
  };
}

test('单流：暂停恰好落在文件已下完 → 直接完成，不再走 -C - 续传', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'done.bin');
  const control = createControl();
  const spawn = makeSpawn(({ index }) => (index === 0
    ? { code: 0, stdout: '206 1' }
    : {
      write: Buffer.alloc(10, 0x41),
      // 文件已完整落盘时用户点了暂停：子进程被打断，但结果应视为完成
      after: () => control.pause(),
    }));
  const { adapter, context } = contextFor({ destination, control, spawn, expectedSize: 10 });
  try {
    const size = await adapter.transfer(context);
    assert.equal(size, 10);
    assert.equal(spawn.calls.length, 2, '只有探测 + 一次单流请求');
    assert.equal(spawn.calls[1].config.isProbe, false);
    assert.equal(spawn.calls[1].config.resumed, false, '不应再发起 continue-at 续传');
    assert.deepEqual(fs.readdirSync(directory), ['done.bin']);
    assert.equal(fs.statSync(destination).size, 10);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('单流续传遇 416 且文件已完整 → 直接完成，不判引擎失败', async () => {
  const directory = makeTempDir();
  const destination = path.join(directory, 'resumed.bin');
  const control = createControl();
  const spawn = makeSpawn(({ index, config }) => {
    if (index === 0) return { code: 0, stdout: '206 1' };
    if (index === 1) {
      return {
        write: Buffer.alloc(3, 0x42),
        // 下到 3/10 字节时暂停；稍后自动恢复，触发续传
        after: () => {
          control.pause();
          setTimeout(() => control.resume(), 40);
        },
      };
    }
    // 续传请求把剩余 7 字节补齐，但服务器以 416 结束（curl exit 22）
    return {
      write: Buffer.alloc(7, 0x43),
      stdout: '416 0',
      code: 22,
      after: () => assert.equal(config.resumed, true),
    };
  });
  const { adapter, context } = contextFor({ destination, control, spawn, expectedSize: 10 });
  try {
    const size = await adapter.transfer(context);
    assert.equal(size, 10);
    assert.equal(spawn.calls.length, 3, '探测 + 首轮单流 + 一次续传');
    assert.equal(spawn.calls[2].config.resumed, true, '第二轮应是 continue-at 续传');
    assert.deepEqual(fs.readdirSync(directory), ['resumed.bin']);
    assert.equal(fs.statSync(destination).size, 10);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('runProcess：注册 onPause 前 control 已暂停时立即补杀并返回 paused（不白跑一整片）', async () => {
  const { runProcess } = require('../src/main/download-engines/process');
  const control = createControl();
  control.pause();
  let killed = 0;
  const spawn = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.kill = () => {
      killed++;
      if (child.exitCode !== null) return;
      setImmediate(() => { child.exitCode = 0; child.emit('close', null, 'SIGTERM'); });
    };
    return child;
  };
  const result = await runProcess({ command: 'fake', args: [], control, spawn });
  assert.equal(result.paused, true);
  assert.equal(killed, 1, 'spawn 后应立刻被 kill');
});
