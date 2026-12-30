import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { watch } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { stopProcess } from './stop-process.mjs';

const require = createRequire(import.meta.url);
const electron = require('electron');
const root = path.resolve(import.meta.dirname, '..');
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const url = 'http://localhost:5173';

const vite = spawn(process.execPath, [viteBin, '--port', '5173', '--strictPort'], {
  cwd: root,
  stdio: 'inherit',
});

let electronProcess;
let stopping = false;
let restarting = false;
let restartPending = false;
let restartTimer;
const watchers = [];

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  clearTimeout(restartTimer);
  for (const watcher of watchers) watcher.close();
  await Promise.all([stopProcess(electronProcess, 5000), stopProcess(vite, 5000)]);
  process.exit(code);
}

function startElectron() {
  electronProcess = spawn(electron, ['.', '--dev'], {
    cwd: root,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, VITE_DEV_SERVER_URL: url },
  });
  electronProcess.once('error', error => {
    console.error(error.message);
    void shutdown(1);
  });
  electronProcess.once('close', code => {
    if (!stopping && !restarting) void shutdown(code ?? 0);
  });
}

async function restartElectron() {
  if (stopping || restarting) return;
  restarting = true;
  try {
    do {
      restartPending = false;
      await stopProcess(electronProcess, 5000);
      if (stopping) return;
      startElectron();
    } while (restartPending);
  } finally {
    restarting = false;
  }
}

function scheduleRestart() {
  restartPending = true;
  clearTimeout(restartTimer);
  if (restarting || stopping) return;
  restartTimer = setTimeout(() => {
    void restartElectron().catch(error => {
      console.error(error.message);
      void shutdown(1);
    });
  }, 200);
}

async function waitForServer() {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (vite.exitCode !== null) throw new Error('Vite 开发服务器已退出');
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await delay(200);
  }
  throw new Error('等待 Vite 开发服务器超时');
}

vite.once('exit', code => {
  if (!stopping) void shutdown(code ?? 1);
});
vite.once('error', error => {
  console.error(error.message);
  void shutdown(1);
});
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

try {
  await waitForServer();
  if (!stopping) {
    startElectron();
    for (const directory of ['src/main', 'src/preload', 'src/shared']) {
      const watcher = watch(path.join(root, directory), { recursive: true }, scheduleRestart);
      watcher.on('error', error => {
        console.error(error.message);
        void shutdown(1);
      });
      watchers.push(watcher);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  shutdown(1);
}
