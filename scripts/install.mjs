import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, 'out');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} 执行失败，退出码 ${result.status}`);
}

function findInstallers(extension, filter = () => true) {
  return readdirSync(outDir)
    .filter(name => name.toLowerCase().includes('petrel') && name.endsWith(extension) && filter(name))
    .map(name => path.join(outDir, name));
}

function findInstaller(extension, filter) {
  const matches = findInstallers(extension, filter);
  if (matches.length === 0) {
    throw new Error(`未在 out/ 中找到 *${extension} 安装包，请先执行 pnpm package`);
  }
  return matches[0];
}

function installWindows() {
  const installer = findInstaller('.exe', name => /setup/i.test(name));
  console.log(`正在静默安装：${installer}`);
  run(installer, ['/S']);
  console.log('安装完成。');
}

function installMac() {
  const dmgs = findInstallers('.dmg');
  if (dmgs.length === 0) {
    throw new Error('未在 out/ 中找到 .dmg 安装包，请先执行 pnpm package');
  }
  const archDmg = dmgs.find(name => name.includes('-' + process.arch + '.'));
  if (!archDmg && dmgs.length > 1) {
    throw new Error(`找到多个 DMG 但无法确定 ${process.arch} 架构对应的安装包`);
  }
  const dmg = archDmg ?? dmgs[0];
  const mountDir = mkdtempSync(path.join(os.tmpdir(), 'petrel-install-'));
  try {
    run('hdiutil', ['attach', dmg, '-nobrowse', '-noautoopen', '-mountpoint', mountDir]);
    const appName = readdirSync(mountDir).find(name => name.endsWith('.app'));
    if (!appName) throw new Error('DMG 中未找到 .app 应用');
    const target = path.join('/Applications', appName);
    rmSync(target, { recursive: true, force: true });
    run('ditto', [path.join(mountDir, appName), target]);
    console.log(`已安装到：${target}`);
  } finally {
    spawnSync('hdiutil', ['detach', mountDir, '-quiet'], { stdio: 'ignore' });
    rmSync(mountDir, { recursive: true, force: true });
  }
}

function installLinux() {
  const debArch = { x64: 'amd64', arm64: 'arm64' }[process.arch] ?? process.arch;
  const deb = findInstaller('.deb', name => name.includes('-' + debArch + '.') || name.includes('_' + debArch + '.'));
  console.log(`正在安装：${deb}`);
  if (process.getuid?.() === 0) {
    run('dpkg', ['-i', deb]);
  } else {
    run('sudo', ['dpkg', '-i', deb]);
  }
  console.log('安装完成。');
}

const installers = {
  win32: installWindows,
  darwin: installMac,
  linux: installLinux,
};

const install = installers[process.platform];
if (!install) {
  console.error(`不支持的平台：${process.platform}`);
  process.exit(1);
}

try {
  install();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
