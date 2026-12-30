import { spawn } from 'node:child_process';

export async function stopProcess(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  const timer = setTimeout(() => {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', error => console.error(error.message));
    } else child.kill('SIGKILL');
  }, timeoutMs);
  try {
    if (child.connected) child.send('petrel:quit', error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill();
    });
    else child.kill();
    await closed;
  } finally {
    clearTimeout(timer);
  }
}
