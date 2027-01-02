'use strict';

// 外部下载进程托管：统一 windowsHide + 不经 shell，处理 abort / pause / 超时与输出截断。
const { spawn } = require('node:child_process');

const OUTPUT_LIMIT = 8192;
// 活动子进程集合：App 退出时尽力清理（Windows 无 Job Object，只能靠 taskkill /T /F 兜底）。
const activeChildren = new Set();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const child of activeChildren) killTree(child);
    activeChildren.clear();
  });
}

// 杀进程树：win32 用 taskkill /T /F（子进程派生孙进程也能带走），其它平台直接 kill。
function killTree(child, platform = process.platform) {
  if (!child) return;
  const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : 0;
  if (platform === 'win32' && pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {});
      killer.unref?.();
    } catch {}
  }
  try {
    child.kill();
  } catch {}
}

// 运行一个外部进程并等待结束。
// 返回 { code, signal, stdout, stderr, paused, aborted, timedOut, error }；
// paused/aborted 表示本次结束由控制信号触发（退出码不可信，调用方按续传/取消处理）。
function runProcess({ command, args = [], control, spawn: spawnImpl = spawn, timeoutMs = 0, onSpawn } = {}) {
  return new Promise(resolve => {
    let child = null;
    let done = false;
    let stdout = '';
    let stderr = '';
    let paused = false;
    let aborted = false;
    let timedOut = false;
    let timer = null;
    let detachPause = null;
    let onAbort = null;
    const startedAt = Date.now();

    const settle = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { detachPause?.(); } catch {}
      if (onAbort && control?.signal) control.signal.removeEventListener('abort', onAbort);
      if (child) activeChildren.delete(child);
      resolve({ signal: null, paused, aborted, timedOut, error: null, ...result });
    };

    const finish = (code, signal, error = null) => {
      settle({
        code: typeof code === 'number' ? code : -1,
        signal: signal || null,
        stdout: stdout.slice(-OUTPUT_LIMIT),
        stderr: stderr.slice(-OUTPUT_LIMIT),
        error,
        durationMs: Date.now() - startedAt,
      });
    };

    try {
      child = spawnImpl(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      settle({ code: -1, stdout: '', stderr: String(error?.message || error), error });
      return;
    }
    if (!child) {
      settle({ code: -1, stdout: '', stderr: 'spawn returned no child', error: null });
      return;
    }
    activeChildren.add(child);
    installExitHook();
    if (typeof onSpawn === 'function') {
      try { onSpawn(child); } catch {}
    }

    const kill = () => killTree(child);

    if (control) {
      detachPause = control.onPause(() => {
        if (done) return;
        paused = true;
        kill();
      });
      onAbort = () => {
        if (done) return;
        aborted = true;
        kill();
      };
      control.signal.addEventListener('abort', onAbort, { once: true });
      if (control.signal.aborted) onAbort();
      // 暂停可能发生在 spawn 之前的 await 窗口里（onPause 不会补发）：此时立即补杀，避免白跑一整片。
      if (!aborted && control.paused) {
        paused = true;
        kill();
      }
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (done) return;
        timedOut = true;
        kill();
        // 超时不依赖 close 事件回包：直接结算，保证 check 的 5s 上界是硬上界。
        finish(-1, null, null);
      }, timeoutMs);
      timer.unref?.();
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-OUTPUT_LIMIT * 2); });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-OUTPUT_LIMIT * 2); });
    }
    child.once('error', error => {
      stderr += String(error?.message || error);
      finish(-1, null, error);
    });
    child.once('close', (code, signal) => finish(code, signal, null));
  });
}

module.exports = { killTree, runProcess, OUTPUT_LIMIT };
