import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { stopProcess } from '../../scripts/stop-process.mjs';

const require = createRequire(import.meta.url);
const electron = require('electron');
const directory = await mkdtemp(path.join(os.tmpdir(), 'petrel-runtime-'));
const fixture = path.join(import.meta.dirname, 'fixtures/app-runtime.js');
const children = [];
const errors = [];
const timer = setTimeout(() => {
  console.error('应用运行时集成测试超时');
  for (const child of children) child.kill();
  process.exit(1);
}, 30000);

function launch(mode, ...args) {
  const child = spawn(electron, [fixture, directory, mode, ...args], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  });
  child.stderr.on('data', chunk => errors.push(mode + ':' + child.pid + ': ' + chunk.toString()));
  children.push(child);
  return child;
}

async function ready(child) {
  const [message] = await once(child, 'message');
  assert.equal(message.type, 'ready');
  return message;
}

try {
  let development = launch('development');
  const devState = await ready(development);
  const devDirectory = path.join(directory, 'Petrel-dev');
  assert.equal(devState.userData, devDirectory);
  assert.equal(devState.sessionData, devDirectory);
  assert.equal(devState.storage, path.join(devDirectory, 'Partitions', 'petrel'));

  const production = launch('production');
  const prodState = await ready(production);
  assert.equal(prodState.userData, path.join(directory, 'Petrel'));
  assert.equal(prodState.sessionData, prodState.userData);

  const secondInstance = once(development, 'message');
  const duplicate = launch('development', 'https://example.com/open');
  const [code] = await once(duplicate, 'close');
  assert.equal(code, 0);
  const [secondMessage] = await secondInstance;
  assert.equal(secondMessage.type, 'second-instance');
  assert.ok(secondMessage.commandLine.includes('https://example.com/open'));

  for (let attempt = 0; attempt < 3; attempt++) {
    await stopProcess(development, 5000);
    assert.equal(development.exitCode, 0);
    development = launch('development');
    assert.equal((await ready(development)).userData, devDirectory);
  }
  await stopProcess(development, 5000);
  await stopProcess(production, 5000);
  assert.equal(development.exitCode, 0);
  assert.equal(production.exitCode, 0);
  assert.doesNotMatch(errors.join(''), /Unable to (?:move|create) (?:the )?cache|Gpu Cache Creation failed|Database IO error/);

  const unresponsive = spawn(process.execPath, ['-e', 'process.on("message", () => {}); process.send("ready"); setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  });
  children.push(unresponsive);
  await once(unresponsive, 'message');
  await stopProcess(unresponsive, 100);
  assert.ok(unresponsive.exitCode !== null || unresponsive.signalCode !== null);
  console.log('数据目录隔离、单实例锁、连续正常重启及超时进程清理集成测试通过');
} finally {
  clearTimeout(timer);
  await Promise.all(children.map(child => stopProcess(child, 1000)));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
